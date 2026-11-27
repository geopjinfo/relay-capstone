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

const TIMEOUT_CODES = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function codeOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

/** Any failure to get or read a response: a timeout or abort, or a connection error. Both are transient (REQ-054). */
function transportError(err: unknown, timeout: AbortSignal, signal: AbortSignal): UpstreamError {
  if (err instanceof UpstreamError) return err;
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

async function readCapped(body: Dispatcher.ResponseData['body'], max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > max) {
      body.destroy();
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `upstream response is over ${String(max)} bytes`,
      );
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
 * none). Resolves for any status; callers decide what a non-2xx means. Transport failures throw
 * UpstreamError, transient.
 */
export async function exchange(
  req: ExchangeRequest,
  opts: ExchangeOptions,
): Promise<ExchangeResponse> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
  if (req.json !== undefined) headers['content-type'] = 'application/json';
  try {
    const res = await request(req.url, {
      method: req.method,
      headers,
      ...(req.json === undefined ? {} : { body: JSON.stringify(req.json) }),
      signal,
      ...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
    });
    const resHeaders = flatHeaders(res.headers);
    const declared = Number(resHeaders['content-length']);
    if (Number.isFinite(declared) && declared > opts.maxResponseBytes) {
      res.body.destroy();
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `upstream response is over ${String(opts.maxResponseBytes)} bytes`,
      );
    }
    const text = await readCapped(res.body, opts.maxResponseBytes);
    if (!isJson(resHeaders['content-type'])) {
      return { status: res.statusCode, headers: resHeaders, body: text, unparsedJson: false };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return { status: res.statusCode, headers: resHeaders, body: parsed, unparsedJson: false };
    } catch {
      return { status: res.statusCode, headers: resHeaders, body: text, unparsedJson: true };
    }
  } catch (err) {
    throw transportError(err, timeout, opts.signal);
  }
}
