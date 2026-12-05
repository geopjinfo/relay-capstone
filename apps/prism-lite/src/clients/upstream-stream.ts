import type {
  StreamEvent,
  UpstreamFailure,
  UpstreamResult,
  UpstreamStreamCall,
  UpstreamStreamResult,
} from '../services/ports.js';

/** A stream that broke after its first event; the caller can no longer fail over. */
export class StreamFailure extends Error {
  override readonly name = 'StreamFailure';
  constructor(
    readonly failure: UpstreamFailure,
    message: string,
  ) {
    super(message);
  }
}

type Failed = Extract<UpstreamResult, { kind: 'failed' }>;

const failed = (failure: UpstreamFailure, status: number, message: string): Failed => ({
  kind: 'failed',
  failure,
  status,
  message,
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The status mapping a plain call uses, so a stream fails over on the same answers. */
export function statusFailure(status: number): Failed | undefined {
  if (status === 429) return failed('rate_limited', 429, 'rate limited');
  // A provider-side timeout: the next target may answer, as Relay treats 408 (REQ-054).
  if (status === 408) return failed('timeout', 408, 'upstream timed out');
  if (status >= 500) return failed('unavailable', status, 'upstream error');
  if (status < 200 || status > 299) return failed('rejected', status, 'upstream refused');
  return undefined;
}

/** The joined `data:` lines of one SSE event block, or undefined for a comment-only block. */
function dataOf(block: string): string | undefined {
  const lines = block
    .split(/\r\n|\n|\r/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => (l.startsWith('data: ') ? l.slice(6) : l.slice(5)));
  return lines.length === 0 ? undefined : lines.join('\n');
}

/** Reads SSE events off a body, holding at most `max` bytes in all. */
class EventReader {
  private buf = '';
  private size = 0;
  private ended = false;
  private readonly decoder = new TextDecoder();

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly max: number,
  ) {}

  async next(): Promise<StreamEvent | 'done'> {
    for (;;) {
      const block = this.take();
      if (block !== undefined) {
        const raw = dataOf(block);
        if (raw === undefined) continue;
        if (raw === '[DONE]') return 'done';
        let data: unknown;
        try {
          data = JSON.parse(raw);
        } catch {
          data = undefined;
        }
        if (!isRecord(data)) throw new StreamFailure('unavailable', 'event is not a JSON object');
        return { raw, data };
      }
      if (this.ended) throw new StreamFailure('unavailable', 'stream ended without [DONE]');
      const { done, value } = await this.reader.read();
      if (done) {
        this.buf += this.decoder.decode();
        this.ended = true;
        continue;
      }
      this.size += value.byteLength;
      if (this.size > this.max) throw new StreamFailure('unavailable', 'stream too large');
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }

  /** The next complete event block; once the body ended, whatever is left counts as one. */
  private take(): string | undefined {
    const end = /\r\n\r\n|\n\n|\r\r/.exec(this.buf);
    if (end !== null) {
      const block = this.buf.slice(0, end.index);
      this.buf = this.buf.slice(end.index + end[0].length);
      return block;
    }
    if (this.ended && this.buf.trim() !== '') {
      const block = this.buf;
      this.buf = '';
      return block;
    }
    return undefined;
  }
}

/**
 * One streaming call to one target. It resolves open only once the first event is in, so
 * anything that goes wrong before then is a plain failure and the next target can be tried.
 */
export async function openStream(
  config: { readonly baseUrl: string | undefined; readonly apiKey: string; readonly max: number },
  req: UpstreamStreamCall,
): Promise<UpstreamStreamResult> {
  if (config.baseUrl === undefined) return failed('rejected', 0, 'unknown provider');
  const ctl = new AbortController();
  // Set from timers and the abort listener, so it lives in an object the checker can't narrow.
  const live: { timedOut: boolean; body?: ReadableStreamDefaultReader<Uint8Array> } = {
    timedOut: false,
  };
  // Cancelling the reader too ends a pending read even if the abort doesn't reach the body.
  const stop = () => {
    ctl.abort();
    live.body?.cancel().catch(() => undefined);
  };
  const expire = () => {
    live.timedOut = true;
    stop();
  };
  let gap: NodeJS.Timeout | undefined;
  const arm = (ms: number) => {
    clearTimeout(gap);
    gap = setTimeout(expire, Math.max(1, Math.floor(ms)));
  };
  const total = setTimeout(expire, Math.max(1, Math.floor(req.maxMs)));
  const onAbort = stop;
  req.signal.addEventListener('abort', onAbort, { once: true });
  if (req.signal.aborted) ctl.abort();
  let closed = false;
  const cancel = () => {
    if (closed) return;
    closed = true;
    clearTimeout(gap);
    clearTimeout(total);
    req.signal.removeEventListener('abort', onAbort);
    stop();
  };
  arm(req.timeoutMs);

  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      // Usage is forced on: it is the only true cost of a stream (REQ-523).
      body: JSON.stringify({
        ...req.body,
        model: req.target.model,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: ctl.signal,
      // As for a plain call: a redirect would carry the key elsewhere (REQ-276).
      redirect: 'error',
    });
  } catch {
    cancel();
    return live.timedOut
      ? failed('timeout', 0, 'upstream timed out')
      : failed('unavailable', 0, 'upstream unreachable');
  }
  const refused = statusFailure(res.status);
  const isStream = /^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '');
  if (refused !== undefined || !isStream || res.body === null) {
    cancel();
    return refused ?? failed('unavailable', res.status, 'not an event stream');
  }

  live.body = res.body.getReader();
  const reader = new EventReader(live.body, config.max);
  const next = async (): Promise<StreamEvent | 'done'> => {
    try {
      return await reader.next();
    } catch (err) {
      if (live.timedOut) throw new StreamFailure('timeout', 'upstream timed out');
      if (err instanceof StreamFailure) throw err;
      throw new StreamFailure('unavailable', 'upstream stream broke');
    }
  };

  let first: StreamEvent | 'done';
  try {
    first = await next();
  } catch (err) {
    cancel();
    const f = err instanceof StreamFailure ? err : new StreamFailure('unavailable', 'broke');
    return failed(f.failure, res.status, f.message);
  }
  if (first === 'done') {
    cancel();
    return failed('unavailable', res.status, 'stream ended before any event');
  }
  arm(req.idleMs);

  async function* rest(): AsyncGenerator<StreamEvent> {
    try {
      for (;;) {
        const e = await next();
        if (e === 'done') return;
        arm(req.idleMs);
        yield e;
      }
    } finally {
      cancel();
    }
  }
  return { kind: 'open', first, rest: rest(), cancel };
}
