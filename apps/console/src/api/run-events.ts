// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- This public entry point uses Zod Mini so validation can run under the console CSP.
import {
  EventId,
  RunEventMessage,
  RunEventRelayMessage,
  RunEventReset,
} from '@relay/contract/event-stream';
import { API_TIMEOUT_MS, type ApiClient } from './api-fetch.js';
import { createSseParser } from './sse-parser.js';

const MAX_FAILURES = 3;
const FIRST_RETRY_MS = 3_000;
const MAX_RETRY_MS = 30_000;
const FALLBACK_RETRY_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const IDLE_TIMEOUT_MS = 3 * HEARTBEAT_MS;

const CHANNEL_NAME = 'relay-run-events';

export type RunFeedStatus = 'connecting' | 'streaming' | 'polling';

interface FeedCallbacks {
  onRun: (event: ReturnType<typeof RunEventMessage.parse>, id: string) => void;
  onRefresh: () => void;
  onStatus: (status: RunFeedStatus) => void;
  onHeartbeat?: () => void;
}

/** The caller keeps the cursor for the lifetime of the signed-in tab, including a pause. */
export function followRunEvents(
  client: ApiClient,
  cursor: { id: string },
  callbacks: FeedCallbacks,
): () => void {
  let stopped = false;
  let failures = 0;
  let fallback = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt: AbortController | undefined;

  async function connect(): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    attempt = controller;
    const abort = (): void => {
      controller.abort();
    };
    let watchdog = setTimeout(abort, API_TIMEOUT_MS);
    let denied = false;

    function watchBody(): void {
      clearTimeout(watchdog);
      watchdog = setTimeout(abort, IDLE_TIMEOUT_MS);
    }

    try {
      const response = await client.openRunEvents(cursor.id, signal);
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      denied = [401, 403, 404].includes(response.status);
      const body = response.body;
      if (signal.aborted || !response.ok || mime !== 'text/event-stream' || body === null) {
        await body?.cancel();
        return;
      }

      const opened = Date.now();
      const reader = body.getReader();
      const cancel = (): void => {
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener('abort', cancel, { once: true });
      function markStreaming(): void {
        fallback = false;
        callbacks.onStatus('streaming');
      }

      function refreshAtHead(): void {
        // Without a cursor the server starts at its head. Read current state after it attaches.
        if (cursor.id === '') callbacks.onRefresh();
      }

      function confirmProbe(): boolean {
        if (!fallback) return false;
        failures = 0;
        markStreaming();
        return true;
      }

      const parser = createSseParser(
        ({ event, id, data }) => {
          if (signal.aborted) return;
          if (event === 'revoked') {
            denied = true;
            controller.abort();
          } else if (event === 'reset') {
            RunEventReset.parse(JSON.parse(data));
            confirmProbe();
            cursor.id = '';
            callbacks.onRefresh();
          } else if (event === 'run') {
            const message = RunEventMessage.parse(JSON.parse(data));
            const nextId = EventId.parse(id);
            if (confirmProbe()) refreshAtHead();
            if (nextId !== cursor.id) {
              cursor.id = nextId;
              callbacks.onRun(message, nextId);
              failures = 0;
            }
          }
        },
        () => {
          if (signal.aborted) return;
          if (confirmProbe()) refreshAtHead();
          callbacks.onHeartbeat?.();
        },
      );
      try {
        if (!fallback) {
          markStreaming();
          refreshAtHead();
        }
        const decoder = new TextDecoder();
        watchBody();
        for (;;) {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) break;
          watchBody();
          if (Date.now() - opened >= HEARTBEAT_MS) failures = 0;
          parser.push(decoder.decode(value, { stream: true }));
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
      }
    } catch {
      // A fetch error, malformed frame or interrupted body takes the same retry path as EOF.
    } finally {
      clearTimeout(watchdog);
      controller.abort();
      if (!stopped) {
        failures += 1;
        fallback ||= denied || failures >= MAX_FAILURES;
        callbacks.onStatus(fallback ? 'polling' : 'connecting');
        const delay = fallback
          ? FALLBACK_RETRY_MS
          : Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
        const jittered = Math.min(
          fallback ? FALLBACK_RETRY_MS : MAX_RETRY_MS,
          delay * (0.8 + 0.4 * Math.random()),
        );
        retry = setTimeout(() => void connect(), jittered);
      }
    }
  }

  void connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    attempt?.abort();
  };
}

/** One signed-in tab per origin holds the stream. The others queue for the same Web Lock. */
export function followSharedRunEvents(
  client: ApiClient,
  cursor: { id: string },
  callbacks: FeedCallbacks,
): () => void {
  callbacks.onStatus('polling');
  const browser: { locks?: LockManager } = navigator;
  const { locks } = browser;
  if (locks === undefined || typeof BroadcastChannel === 'undefined') return () => {};

  const channel = new BroadcastChannel(CHANNEL_NAME);
  const queued = new AbortController();
  let stopStream: (() => void) | undefined;
  let leaderStatus: RunFeedStatus = 'connecting';
  let receiving = false;
  let leaderTimeout: ReturnType<typeof setTimeout> | undefined;

  function publish(message: ReturnType<typeof RunEventRelayMessage.parse>): void {
    channel.postMessage(message);
  }

  function setReceiving(next: boolean): void {
    clearTimeout(leaderTimeout);
    if (receiving !== next) {
      receiving = next;
      callbacks.onStatus(next ? 'streaming' : 'polling');
      if (next) callbacks.onRefresh();
    }
    if (next)
      leaderTimeout = setTimeout(() => {
        setReceiving(false);
      }, IDLE_TIMEOUT_MS);
  }

  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    const parsed = RunEventRelayMessage.safeParse(data);
    if (!parsed.success) return;
    const message = parsed.data;
    if (stopStream !== undefined) {
      if (message === 'hello') publish(leaderStatus);
      return;
    }
    if (typeof message === 'object') {
      setReceiving(true);
      if (message.id !== cursor.id) {
        cursor.id = message.id;
        callbacks.onRun(message.event, message.id);
      }
    } else if (message === 'refresh') {
      cursor.id = '';
      callbacks.onRefresh();
    } else if (message !== 'hello') {
      setReceiving(message === 'streaming');
    }
  };

  function stop(): void {
    if (queued.signal.aborted) return;
    queued.abort();
    stopStream?.();
    if (stopStream !== undefined) publish('polling');
    channel.close();
    clearTimeout(leaderTimeout);
  }

  void locks
    .request(CHANNEL_NAME, { signal: queued.signal }, async () => {
      if (queued.signal.aborted) return;
      clearTimeout(leaderTimeout);
      callbacks.onStatus(leaderStatus);
      publish(leaderStatus);
      stopStream = followRunEvents(client, cursor, {
        onRun: (event, id) => {
          callbacks.onRun(event, id);
          publish({ event, id });
        },
        onRefresh: () => {
          callbacks.onRefresh();
          publish('refresh');
        },
        onStatus: (status) => {
          leaderStatus = status;
          callbacks.onStatus(status);
          publish(status);
        },
        onHeartbeat: () => {
          publish(leaderStatus);
        },
      });
      await new Promise<void>((resolve) => {
        queued.signal.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
      });
    })
    .catch(() => {
      if (!queued.signal.aborted) {
        callbacks.onStatus('polling');
        stop();
      }
    });
  publish('hello');
  return stop;
}
