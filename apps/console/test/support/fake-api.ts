export interface Recorded {
  method: string;
  path: string;
  headers: Headers;
  body: string | null;
  signal: AbortSignal | null;
}

export type Responder = (call: Recorded) => Response | Promise<Response>;

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function apiError(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return json(status, { error: { code, message } }, headers);
}

/** A `fetch` that routes by "METHOD path" and records every call. Unknown routes are a 404. */
export function fakeFetch(routes: Record<string, Responder>): {
  fetch: typeof fetch;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.pathname + input.search
          : input.url;
    const call: Recorded = {
      method: init?.method ?? 'GET',
      path,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
      signal: init?.signal ?? null,
    };
    calls.push(call);
    const signal = init?.signal;
    if (signal?.aborted === true) throw new DOMException('aborted', 'AbortError');
    const responder = routes[`${call.method} ${path}`];
    if (!responder) return apiError(404, 'not_found', `no fake for ${call.method} ${path}`);
    if (!signal) return responder(call);
    // Real fetch rejects with the signal's reason on abort, even mid-wait; so does this one.
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error('aborted'));
      });
      Promise.resolve()
        .then(() => responder(call))
        .then(resolve, reject);
    });
  };
  return { fetch: impl, calls };
}

export function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => {
      map.clear();
    },
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}
