import { UpstreamError } from '@relay/engine';
import { request, type Dispatcher } from 'undici';
import { DestinationBlockedError } from './ssrf-guard.js';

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
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly json?: unknown;
  /** A JSON body already serialised, sent byte for byte (a signed body must not be re-encoded). */
  readonly rawJson?: string;
  /** A 2xx's body comes back as its bytes, whatever its content type (REQ-463). */
  readonly binary?: boolean;
  /** Sent as application/x-www-form-urlencoded, as an OAuth2 token request is (REQ-466). */
  readonly form?: Readonly<Record<string, string>>;
}

export interface ExchangeResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Parsed JSON when the content-type is application/json, the text otherwise; a Uint8Array for a binary 2xx. */
  readonly body: unknown;
  /** True when a JSON content-type came with a body that doesn't parse; `body` is then the text. */
  readonly unparsedJson: boolean;
  /** The body passed maxResponseBytes and was discarded unread; `body` is null (REQ-076). */
  readonly tooLarge: boolean;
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

// Failures to open the connection: nothing of the request was written (REQ-585, D-1604). A reset,
// a TLS failure or an unreachable route are left out, since a reset can follow a written request.
const NOT_CONNECTED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** True only when every connection attempt behind the error failed before connecting. */
function neverConnected(err: unknown): boolean {
  // Happy Eyeballs tries each address and reports them together; all of them must be refusals.
  if (err instanceof AggregateError && err.errors.length > 0) {
    return err.errors.every((e) => neverConnected(e));
  }
  return NOT_CONNECTED_CODES.has(codeOf(err) ?? '');
}

function codeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

/** The guard's refusal, whether undici passed it on as is or wrapped it as a cause. */
export function blockedBy(err: unknown): DestinationBlockedError | undefined {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e instanceof DestinationBlockedError) return e;
  }
  return undefined;
}

/** A failure to send or read: a refused request is permanent; a timeout, abort or connection error is transient (REQ-054). */
export function transportError(
  err: unknown,
  timeout: AbortSignal,
  signal: AbortSignal,
): UpstreamError {
  if (err instanceof UpstreamError) return err;
  // Nothing was sent, and the same URL resolves the same way next time, so retrying can't help.
  const blocked = blockedBy(err);
  if (blocked !== undefined) {
    return new UpstreamError('destination_blocked', 'permanent', blocked.message, { cause: err });
  }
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
      ...(neverConnected(err) ? { notSent: true } : {}),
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

/** The body's bytes, or undefined once it passes the cap; a bigger body is never kept in part. */
async function readCapped(
  body: Dispatcher.ResponseData['body'],
  max: number,
): Promise<Buffer | undefined> {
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
  return Buffer.concat(chunks);
}

function isJson(contentType: string | undefined): boolean {
  // Parameters such as `; charset=utf-8` don't change the media type (SAD section 6).
  const media = contentType?.split(';')[0]?.trim().toLowerCase();
  return media === 'application/json' || (media?.endsWith('+json') ?? false);
}

/**
 * One HTTP exchange with a timeout, the response cap and no redirects (undici's `request` follows
 * none). Resolves for any status; callers decide what a non-2xx or an over-cap body means. Send and read failures throw UpstreamError with their class.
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
  const headers: Record<string, string> = {
    accept: req.binary === true ? '*/*' : 'application/json',
  };
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
  if (req.json !== undefined || req.rawJson !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (req.form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
  const body =
    req.form !== undefined
      ? new URLSearchParams(Object.entries(req.form)).toString()
      : (req.rawJson ?? (req.json === undefined ? undefined : JSON.stringify(req.json)));
  try {
    const res = await request(req.url, {
      method: req.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal,
      ...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
    });
    const status = res.statusCode;
    const resHeaders = flatHeaders(res.headers);
    const declared = Number(resHeaders['content-length']);
    let bytes: Buffer | undefined;
    // A HEAD's content-length is the size of a GET's body; none of it comes back.
    if (req.method !== 'HEAD' && Number.isFinite(declared) && declared > opts.maxResponseBytes) {
      discard(res.body);
    } else {
      bytes = await readCapped(res.body, opts.maxResponseBytes);
    }
    if (bytes === undefined) {
      // Callers decide: a non-2xx keeps its own class, so a gateway's big 502 page still retries (D-086).
      return { status, headers: resHeaders, body: null, unparsedJson: false, tooLarge: true };
    }
    if (req.binary === true && status >= 200 && status <= 299) {
      // A plain Uint8Array view, so callers never depend on Buffer.
      const body = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { status, headers: resHeaders, body, unparsedJson: false, tooLarge: false };
    }
    const text = bytes.toString('utf8');
    if (!isJson(resHeaders['content-type'])) {
      return { status, headers: resHeaders, body: text, unparsedJson: false, tooLarge: false };
    }
    // An empty JSON body (a 204, or a 200 with nothing in it) is no value, not a parse failure.
    if (text.trim() === '')
      return { status, headers: resHeaders, body: null, unparsedJson: false, tooLarge: false };
    try {
      const parsed: unknown = JSON.parse(text);
      return { status, headers: resHeaders, body: parsed, unparsedJson: false, tooLarge: false };
    } catch {
      return { status, headers: resHeaders, body: text, unparsedJson: true, tooLarge: false };
    }
  } catch (err) {
    throw transportError(err, timeout, opts.signal);
  }
}

export interface FetchTextResponse {
  readonly status: number;
  /** The media type without parameters, lowercased; empty when the response named none. */
  readonly mediaType: string;
  /** The body as UTF-8 text; null for a non-2xx answer or one past maxResponseBytes. */
  readonly text: string | null;
  /** The 2xx body passed maxResponseBytes and was discarded. */
  readonly tooLarge: boolean;
}

/**
 * One GET whose 2xx body comes back as text, never parsed, so a caller can hash or hand on what
 * was served (an OpenAPI spec, REQ-493). Any other status's body is dropped unread. Same timeout,
 * cap and no-redirect rules as `exchange`; transport failures throw UpstreamError with their class.
 */
export async function fetchText(
  url: string,
  accept: string,
  opts: ExchangeOptions,
): Promise<FetchTextResponse> {
  if (!Number.isSafeInteger(opts.timeoutMs) || opts.timeoutMs <= 0 || opts.timeoutMs > MAX_TIMER_MS)
    throw new RangeError(`timeout must be a whole number of ms, got ${String(opts.timeoutMs)}`);
  if (!Number.isSafeInteger(opts.maxResponseBytes) || opts.maxResponseBytes <= 0)
    throw new RangeError(
      `maxResponseBytes must be a positive whole number, got ${String(opts.maxResponseBytes)}`,
    );
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  try {
    const res = await request(url, {
      method: 'GET',
      headers: { accept },
      signal,
      ...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
    });
    const headers = flatHeaders(res.headers);
    const mediaType = headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
    const status = res.statusCode;
    if (status < 200 || status >= 300) {
      discard(res.body);
      return { status, mediaType, text: null, tooLarge: false };
    }
    const declared = Number(headers['content-length']);
    if (Number.isFinite(declared) && declared > opts.maxResponseBytes) {
      discard(res.body);
      return { status, mediaType, text: null, tooLarge: true };
    }
    // Decode once at the end so a character split across chunks stays whole.
    const bytes = await readCapped(res.body, opts.maxResponseBytes);
    if (bytes === undefined) return { status, mediaType, text: null, tooLarge: true };
    return { status, mediaType, text: bytes.toString('utf8'), tooLarge: false };
  } catch (err) {
    throw transportError(err, timeout, opts.signal);
  }
}
