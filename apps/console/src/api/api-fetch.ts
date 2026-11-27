import type { TokenStore } from './token-store.js';

/** One constant, not env: the console has no config surface (SAD 5.3). */
export const API_TIMEOUT_MS = 10_000;

export type ApiErrorKind = 'http' | 'network' | 'timeout';

/** Every failed call becomes one of these, so pages render one banner shape (REQ-037). */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly kind: ApiErrorKind;
  /** HTTP status; null for network errors and timeouts. */
  readonly status: number | null;
  /** The contract `error.code`; null when the body wasn't a contract error. */
  readonly code: string | null;
  readonly requestId: string;
  /** From `Retry-After`, in ms, when the api sent one. */
  readonly retryAfterMs: number | null;

  constructor(init: {
    kind: ApiErrorKind;
    message: string;
    requestId: string;
    status?: number | null;
    code?: string | null;
    retryAfterMs?: number | null;
  }) {
    super(init.message);
    this.kind = init.kind;
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.requestId = init.requestId;
    this.retryAfterMs = init.retryAfterMs ?? null;
  }
}

export interface ApiClientDeps {
  fetch: typeof fetch;
  tokens: TokenStore;
  newRequestId?: () => string;
  timeoutMs?: number;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  signal?: AbortSignal;
}

/** The answer and its status; cancel tells 200 from 202 by it (REQ-035). */
export interface ApiResponse<T> {
  status: number;
  body: T;
}

export interface ApiClient {
  request<T>(path: string, options?: RequestOptions): Promise<ApiResponse<T>>;
}

function contractError(body: unknown): { code: string; message: string } | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) return null;
  const error: unknown = body.error;
  if (typeof error !== 'object' || error === null) return null;
  if (!('code' in error) || !('message' in error)) return null;
  const { code, message } = error;
  return typeof code === 'string' && typeof message === 'string' ? { code, message } : null;
}

function retryAfterMs(header: string | null): number | null {
  if (header === null || !/^[0-9]{1,4}$/.test(header.trim())) return null;
  return Number(header.trim()) * 1000;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createApiClient(deps: ApiClientDeps): ApiClient {
  const newRequestId = deps.newRequestId ?? (() => crypto.randomUUID());
  const timeoutMs = deps.timeoutMs ?? API_TIMEOUT_MS;

  return {
    async request<T>(path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
      const requestId = newRequestId();
      const headers: Record<string, string> = {
        accept: 'application/json',
        'x-request-id': requestId,
      };
      const token = deps.tokens.get();
      if (token !== null) headers.authorization = `Bearer ${token}`;
      if (options.body !== undefined) headers['content-type'] = 'application/json';

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

      let response: Response;
      try {
        response = await deps.fetch(path, {
          method: options.method ?? 'GET',
          headers,
          signal,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
      } catch (cause) {
        // A caller abort (query cancelled, page left) is not an error to show; let it through.
        if (options.signal?.aborted === true) throw cause;
        if (timeout.aborted) {
          throw new ApiError({
            kind: 'timeout',
            message: `The api didn't answer within ${String(timeoutMs / 1000)} s.`,
            requestId,
          });
        }
        throw new ApiError({
          kind: 'network',
          message: "Couldn't reach the api. Check that it's running.",
          requestId,
        });
      }

      const shownId = response.headers.get('x-request-id') ?? requestId;
      const body = await readJson(response);
      if (response.ok) {
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the console imports contract types only, so this is the one place a body takes its contract type; the api's contract tests (REQ-085) hold the shape.
        return { status: response.status, body: body as T };
      }

      if (response.status === 401) deps.tokens.clear();
      const parsed = contractError(body);
      throw new ApiError({
        kind: 'http',
        status: response.status,
        // A body that isn't a contract error is never shown; it could be a proxy page.
        code: parsed?.code ?? null,
        message: parsed?.message ?? `The api answered ${String(response.status)} without details.`,
        requestId: shownId,
        retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
      });
    },
  };
}
