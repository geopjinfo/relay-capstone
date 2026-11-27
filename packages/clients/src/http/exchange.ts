import { UpstreamError } from '@relay/engine';
import { request, type Dispatcher } from 'undici';

export interface ExchangeOptions {
  /** This call's own timeout (HTTP_TIMEOUT_MS or the AI deadline); a hung upstream fails the step, never the worker. */
  readonly timeoutMs: number;
  /** UPSTREAM_MAX_RESPONSE_BYTES: reading stops past it and the call fails, never truncates (REQ-076). */
  readonly maxResponseBytes: number;
  /** Aborted on lease loss or shutdown. */
  readonly signal: AbortSignal;
  /** Tests pass a MockAgent; production uses undici's global dispatcher. */
  readonly dispatcher?: Dispatcher | undefined;
}

export interface ExchangeRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly json?: unknown;
}

export interface ExchangeResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Parsed JSON when the content-type is application/json, the text otherwise. */
  readonly body: unknown;
  /** True when a JSON content-type came with a body that doesn't parse; `body` is then the text. */
  readonly unparsedJson: boolean;
}

// undici refuses these before anything is sent; the same request fails the same way every time.
const REQUEST_CODES = new Set([
  'UND_ERR_INVALID_ARG',
  'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_NOT_SUPPORTED',
]);

// The largest delay a Node timer takes.
const MAX_TIMER_MS = 2_147_483_647;

const TIMEOUT_CODES = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function codeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

/** A failure to send or read: a refused request is permanent; a timeout, abort or connection error is transient (REQ-054). */
function transportError(err: unknown, timeout: AbortSignal, signal: AbortSignal): UpstreamError {
  if (err instanceof UpstreamError) return err;
  if (REQUEST_CODES.has(codeOf(err) ?? '')) {
    const detail = err instanceof Error ? err.message : String(err);
    return new UpstreamError(
      'invalid_request',
      'permanent',
      `request refused before sending: ${detail}`,
      {
        cause: err,
      },
    );
  }
  if (timeout.aborted || TIMEOUT_CODES.has(codeOf(err) ?? '')) {
    return new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out', {
      cause: err,
    });
  }
  if (signal.aborted) {
    // Lease loss or shutdown: the worker drops this result, so the class only has to be honest.
    return new UpstreamError('upstream_timeout', 'transient', 'upstream call aborted', {
      cause: err,
    });
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new UpstreamError(
    'upstream_network',
    'transient',
    `upstream connection failed: ${detail}`,
    {
      cause: err,
    },
  );
}

function flatHeaders(
  raw: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw).flatMap(([k, v]) =>
      v === undefined ? [] : [[k.toLowerCase(), Array.isArray(v) ? v.join(', ') : v]],
    ),
  );
}

// undici emits 'error' when a body is destroyed; with no listener that error would end the process.
function discard(body: Dispatcher.ResponseData['body']): void {
  body.on('error', () => undefined);
  body.destroy();
}

/** The body as text, or undefined once it passes the cap; a bigger body is never kept in part. */
async function readCapped(
  body: Dispatcher.ResponseData['body'],
  max: number,
): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > max) {
      discard(body);
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isJson(contentType: string | undefined): boolean {
  // Parameters such as `; charset=utf-8` don't change the media type (SAD section 6).
  const media = contentType?.split(';')[0]?.trim().toLowerCase();
  return media === 'application/json' || (media?.endsWith('+json') ?? false);
}

/**
 * One HTTP exchange with a timeout, the response cap and no redirects (undici's `request` follows
 * none). Resolves for any status; callers decide what a non-2xx means, and an over-cap non-2xx
 * comes back with a null body. Send and read failures throw UpstreamError with their class.
 */
export async function exchange(
  req: ExchangeRequest,
  opts: ExchangeOptions,
): Promise<ExchangeResponse> {
  // AbortSignal.timeout throws a RangeError on these; a bad config should name itself instead.
  if (
    !Number.isSafeInteger(opts.timeoutMs) ||
    opts.timeoutMs <= 0 ||
    opts.timeoutMs > MAX_TIMER_MS
  ) {
    throw new RangeError(
      `timeout must be a whole number of ms in 1..${String(MAX_TIMER_MS)}, got ${String(opts.timeoutMs)}`,
    );
  }
  if (!Number.isSafeInteger(opts.maxResponseBytes) || opts.maxResponseBytes <= 0) {
    throw new RangeError(
      `maxResponseBytes must be a positive whole number, got ${String(opts.maxResponseBytes)}`,
    );
  }
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  // Header names are case-insensitive; lowercasing first means a definition's own Accept or
  // Content-Type replaces the default instead of going out as a second header.
  const headers: Record<string, string> = { accept: 'application/json' };
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
  if (req.json !== undefined) headers['content-type'] = 'application/json';
  try {
    const res = await request(req.url, {
      method: req.method,
      headers,
      ...(req.json === undefined ? {} : { body: JSON.stringify(req.json) }),
      signal,
      ...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
    });
    const status = res.statusCode;
    const resHeaders = flatHeaders(res.headers);
    const declared = Number(resHeaders['content-length']);
    let text: string | undefined;
    if (Number.isFinite(declared) && declared > opts.maxResponseBytes) {
      discard(res.body);
    } else {
      text = await readCapped(res.body, opts.maxResponseBytes);
    }
    if (text === undefined) {
      // A non-2xx keeps its own class, so a gateway's big 502 page still retries (D-086).
      if (status < 200 || status > 299) {
        return { status, headers: resHeaders, body: null, unparsedJson: false };
      }
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `upstream response is over ${String(opts.maxResponseBytes)} bytes`,
      );
    }
    if (!isJson(resHeaders['content-type'])) {
      return { status, headers: resHeaders, body: text, unparsedJson: false };
    }
    // An empty JSON body (a 204, or a 200 with nothing in it) is no value, not a parse failure.
    if (text.trim() === '') return { status, headers: resHeaders, body: null, unparsedJson: false };
    try {
      const parsed: unknown = JSON.parse(text);
      return { status, headers: resHeaders, body: parsed, unparsedJson: false };
    } catch {
      return { status, headers: resHeaders, body: text, unparsedJson: true };
    }
  } catch (err) {
    throw transportError(err, timeout, opts.signal);
  }
}
