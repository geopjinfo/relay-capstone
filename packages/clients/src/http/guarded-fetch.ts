import { request, type Dispatcher } from 'undici';

/** What a fetch-style caller passes (an OIDC library, say), narrowed to what is sent here. */
export interface GuardedFetchInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
}

const METHODS = ['GET', 'POST'] as const;
type Method = (typeof METHODS)[number];

/** The guard's own words travel in the error, so the caller can tell a refusal from an outage. */
export class GuardedFetchError extends Error {
  override readonly name = 'GuardedFetchError';
}

function methodOf(method: string): Method {
  const found = METHODS.find((m) => m === method.toUpperCase());
  if (found === undefined) throw new GuardedFetchError(`method ${method} is not sent`);
  return found;
}

function bodyOf(body: unknown): string | Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string' || body instanceof Uint8Array) return body;
  if (body instanceof URLSearchParams) return body.toString();
  throw new GuardedFetchError('only a string, bytes or form body is sent');
}

/**
 * A fetch for small JSON exchanges (OIDC discovery, keys and tokens for an org's own provider,
 * REQ-736) through `dispatcher`, the SSRF guard in production, so an org-supplied URL can't reach
 * the api's own network. undici's request follows no redirect, and a body past `maxBytes` fails the call.
 */
export function createGuardedFetch(opts: {
  readonly dispatcher: Dispatcher;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}): (url: string, init: GuardedFetchInit) => Promise<Response> {
  return async (url, init) => {
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = init.signal === undefined ? timeout : AbortSignal.any([init.signal, timeout]);
    const res = await request(url, {
      method: methodOf(init.method),
      headers: init.headers,
      body: bodyOf(init.body),
      signal,
      dispatcher: opts.dispatcher,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buf.length;
      if (size > opts.maxBytes) {
        res.body.destroy();
        throw new GuardedFetchError(`response over ${String(opts.maxBytes)} bytes`);
      }
      chunks.push(buf);
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) {
      if (value === undefined) continue;
      for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
    }
    // A null-body status can't carry one, even an empty one.
    const nullBody = res.statusCode === 204 || res.statusCode === 304;
    return new Response(nullBody ? null : Buffer.concat(chunks), {
      status: res.statusCode,
      headers,
    });
  };
}
