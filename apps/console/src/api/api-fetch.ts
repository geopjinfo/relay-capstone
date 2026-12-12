import { RUN_EVENT_SESSION_HEADER, RunEventSession } from '@relay/contract/event-stream';
import type { ErrorDetail } from '@relay/contract';
import type { TokenStore } from './token-store.js';

/** One constant, not env: the console has no config surface (SAD 5.3). */
export const API_TIMEOUT_MS = 10_000;
/** The contract's PROVIDER_KEY_HEADER, kept here so the bundle takes no schema code for it. */
export const PROVIDER_KEY_HEADER = 'x-relay-provider-key';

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
  /** The contract's `error.details`, such as a 422's field paths; empty when there were none. */
  readonly details: readonly ErrorDetail[];

  constructor(init: {
    kind: ApiErrorKind;
    message: string;
    requestId: string;
    status?: number | null;
    code?: string | null;
    retryAfterMs?: number | null;
    details?: readonly ErrorDetail[];
  }) {
    super(init.message);
    this.kind = init.kind;
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.requestId = init.requestId;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.details = init.details ?? [];
  }
}

export interface ApiClientDeps {
  fetch: typeof fetch;
  tokens: TokenStore;
  /** Called when the api refuses the session cookie on a data call (REQ-211). */
  onSessionEnded?: () => void;
  newRequestId?: () => string;
  timeoutMs?: number;
  /** The tab's chosen workspace, sent as `X-Relay-Workspace` once one is picked (REQ-731). */
  workspace?: { get: () => string | null };
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Sends no bearer token. A 401 on a data call still ends the cookie session. */
  cookieOnly?: boolean;
  /** Sent as `Idempotency-Key`, so a retried trigger starts one run (REQ-251, D-317). */
  idempotencyKey?: string;
  /** The answer is NDJSON (`POST /sandbox/simulate`): the body is one parsed value per line. */
  ndjson?: boolean;
  /** Sent as `If-Match`: the builder draft revision a save, commit or discard replaces (REQ-314). */
  ifMatch?: number;
  /** Sent as `Relay-Context-SHA256`: the approval's hash as shown, so a decision binds to it (REQ-383). */
  contextSha256?: string;
  /** Overrides API_TIMEOUT_MS for a call known to wait on a model (REQ-562). */
  timeoutMs?: number;
  /** Lets the request outlive a closing page (`fetch` keepalive), for a goodbye such as REQ-330's. */
  keepalive?: boolean;
  /** The caller's own model key, for this one add-on call (REQ-653); sent and never kept here. */
  providerKey?: string;
  /** Sent instead of the held token, for the token prompt's paste check (D-2380); never kept. */
  bearer?: string;
}

/** The answer and its status; cancel tells 200 from 202 by it (REQ-035). */
export interface ApiResponse<T> {
  status: number;
  body: T;
  /** The body as received, for a caller that must not take numbers through JSON.parse. */
  raw?: string;
  runEventSession?: string;
}

export interface ApiClient {
  openRunEvents(lastEventId: string, signal: AbortSignal, session?: string): Promise<Response>;
  request<T>(path: string, options?: RequestOptions): Promise<ApiResponse<T>>;
}

const isErrorDetail = (d: unknown): d is ErrorDetail =>
  typeof d === 'object' &&
  d !== null &&
  'code' in d &&
  'path' in d &&
  'message' in d &&
  typeof d.code === 'string' &&
  typeof d.path === 'string' &&
  typeof d.message === 'string';

function contractError(
  body: unknown,
): { code: string; message: string; details: ErrorDetail[] } | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) return null;
  const error: unknown = body.error;
  if (typeof error !== 'object' || error === null) return null;
  if (!('code' in error) || !('message' in error)) return null;
  const { code, message } = error;
  const listed: unknown = 'details' in error ? error.details : undefined;
  const details = Array.isArray(listed) ? listed.filter(isErrorDetail) : [];
  return typeof code === 'string' && typeof message === 'string'
    ? { code, message, details }
    : null;
}

// Capped, so a proxy's `Retry-After: 3600` can't hold a page on "Loading..." for an hour.
const MAX_RETRY_AFTER_MS = 10_000;

function retryAfterMs(header: string | null): number | null {
  if (header === null || !/^[0-9]{1,4}$/.test(header.trim())) return null;
  return Math.min(Number(header.trim()) * 1000, MAX_RETRY_AFTER_MS);
}

type Parsed = { kind: 'empty' } | { kind: 'json'; value: unknown } | { kind: 'not_json' };

function parseNdjson(text: string): Parsed {
  const values: unknown[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const one = parseBody(line);
    if (one.kind !== 'json') return { kind: 'not_json' };
    values.push(one.value);
  }
  return { kind: 'json', value: values };
}

function parseBody(text: string): Parsed {
  if (text === '') return { kind: 'empty' };
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch {
    return { kind: 'not_json' };
  }
}

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function createApiClient(deps: ApiClientDeps): ApiClient {
  const newRequestId = deps.newRequestId ?? (() => crypto.randomUUID());
  const timeoutMs = deps.timeoutMs ?? API_TIMEOUT_MS;
  const workspaceHeader = (): Record<string, string> => {
    const id = deps.workspace?.get() ?? null;
    // Storage another script on the origin could edit: only an id-shaped value goes out.
    return id === null || !WORKSPACE_ID.test(id) ? {} : { 'x-relay-workspace': id };
  };

  return {
    async openRunEvents(lastEventId, signal, session) {
      const response = await deps.fetch('/events', {
        credentials: 'same-origin',
        headers: {
          accept: 'text/event-stream',
          'x-request-id': newRequestId(),
          'x-relay-csrf': '1',
          ...(lastEventId === '' ? {} : { 'last-event-id': lastEventId }),
          ...(session === undefined ? {} : { [RUN_EVENT_SESSION_HEADER]: session }),
          ...workspaceHeader(),
        },
        signal,
      });
      if (response.status === 401) {
        // A proxy can return its own 401. Only Relay's auth error ends the session.
        const body: unknown = await response.json().catch(() => undefined);
        if (!signal.aborted && contractError(body)?.code === 'unauthorized') {
          deps.onSessionEnded?.();
        }
      }
      return response;
    },
    async request<T>(path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
      const requestId = newRequestId();
      const headers: Record<string, string> = {
        accept:
          options.ndjson === true ? 'application/x-ndjson, application/json' : 'application/json',
        'x-request-id': requestId,
        // A signed-in change must carry it (REQ-217); only script on this origin can add it.
        'x-relay-csrf': '1',
        ...workspaceHeader(),
      };
      const token = options.cookieOnly === true ? null : (options.bearer ?? deps.tokens.get());
      if (token !== null) headers.authorization = `Bearer ${token}`;
      if (options.body !== undefined) headers['content-type'] = 'application/json';
      if (options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey;
      if (options.ifMatch !== undefined) headers['if-match'] = `"${String(options.ifMatch)}"`;
      if (options.contextSha256 !== undefined) {
        headers['relay-context-sha256'] = options.contextSha256;
      }
      if (options.providerKey !== undefined) headers[PROVIDER_KEY_HEADER] = options.providerKey;

      const waitMs = options.timeoutMs ?? timeoutMs;
      const timeout = AbortSignal.timeout(waitMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

      // The timeout can fire while the body streams too, so both waits share one classification.
      let response: Response;
      let text: string;
      try {
        response = await deps.fetch(path, {
          method: options.method ?? 'GET',
          headers,
          signal,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          ...(options.keepalive === true ? { keepalive: true } : {}),
        });
        text = await response.text();
      } catch (cause) {
        // A caller abort (query cancelled, page left) is not an error to show; let it through.
        if (options.signal?.aborted === true) throw cause;
        if (timeout.aborted) {
          throw new ApiError({
            kind: 'timeout',
            message: `The api didn't answer within ${String(waitMs / 1000)} s.`,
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
      // Errors are contract JSON whatever was asked for.
      const body = response.ok && options.ndjson === true ? parseNdjson(text) : parseBody(text);
      if (response.ok && body.kind !== 'not_json') {
        const value = body.kind === 'json' ? body.value : undefined;
        const header = response.headers.get(RUN_EVENT_SESSION_HEADER);
        const session = header === null ? undefined : RunEventSession.safeParse(header);
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the console imports contract types only, so this is the one place a body takes its contract type; the api's contract tests (REQ-085) hold the shape.
        const result = value as T;
        return {
          status: response.status,
          body: result,
          raw: text,
          ...(session?.success === true ? { runEventSession: session.data } : {}),
        };
      }

      // Only the token this request sent is cleared; a late 401 mustn't wipe a newer one.
      if (response.status === 401 && token !== null && deps.tokens.get() === token) {
        deps.tokens.clear();
      }
      // With no token, a 401 on a data call means the session cookie stopped working.
      if (response.status === 401 && token === null && !path.startsWith('/auth/')) {
        deps.onSessionEnded?.();
      }
      const parsed = body.kind === 'json' ? contractError(body.value) : null;
      const fallback = response.ok
        ? `The api answered ${String(response.status)} with a body that isn't JSON.`
        : `The api answered ${String(response.status)} without details.`;
      throw new ApiError({
        kind: 'http',
        status: response.status,
        // A body that isn't a contract error is never shown; it could be a proxy page.
        code: parsed?.code ?? null,
        message: parsed?.message ?? fallback,
        requestId: shownId,
        retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
        details: parsed?.details ?? [],
      });
    },
  };
}
