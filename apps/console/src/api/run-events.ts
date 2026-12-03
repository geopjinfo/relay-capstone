// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- This public entry point uses Zod Mini so validation can run under the console CSP.
import { EventId, RunEventMessage } from '@relay/contract/event-stream';
import { API_TIMEOUT_MS, type ApiClient } from './api-fetch.js';
import { createSseParser } from './sse-parser.js';

const MAX_FAILURES = 3;
const FIRST_RETRY_MS = 3_000;
const MAX_RETRY_MS = 30_000;
const FALLBACK_RETRY_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const IDLE_TIMEOUT_MS = 3 * HEARTBEAT_MS;

export type RunFeedStatus = 'connecting' | 'streaming' | 'polling';

interface FeedCallbacks {
  onRun: (event: ReturnType<typeof RunEventMessage.parse>) => void;
  onRefresh: () => void;
  onStatus: (status: RunFeedStatus) => void;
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
      const parser = createSseParser(({ event, id, data }) => {
        if (signal.aborted) return;
        if (event === 'revoked') {
          denied = true;
          controller.abort();
        } else if (event === 'reset') {
          cursor.id = '';
          callbacks.onRefresh();
        } else if (event === 'run') {
          const message = RunEventMessage.parse(JSON.parse(data));
          const nextId = EventId.parse(id);
          if (nextId !== cursor.id) {
            callbacks.onRun(message);
            cursor.id = nextId;
            failures = 0;
          }
        }
      });
      try {
        fallback = false;
        callbacks.onStatus('streaming');
        // Without a cursor the server starts at its head. Read current state after it attaches.
        if (cursor.id === '') callbacks.onRefresh();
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
