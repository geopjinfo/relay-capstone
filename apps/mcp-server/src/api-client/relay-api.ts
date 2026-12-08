import {
  CancelResponse,
  ErrorBody,
  Run,
  TriggerResponse,
  WorkflowList,
  type WorkflowSummary,
} from '@relay/contract';
import type { z } from 'zod';

// REQ-131, REQ-132: the four public routes the server may call, and nothing else. Every request's
// method and resolved pathname is checked against them before it goes out, so no id can walk the
// path to /approvals/{id}/approve, whatever the tool schemas let through.
const SEGMENT = '[A-Za-z0-9_-]{1,64}';
const ROUTES: readonly { readonly method: 'GET' | 'POST'; readonly path: RegExp }[] = [
  { method: 'GET', path: /^\/workflows$/ },
  { method: 'POST', path: new RegExp(`^/workflows/${SEGMENT}/trigger$`) },
  { method: 'GET', path: new RegExp(`^/runs/${SEGMENT}$`) },
  { method: 'POST', path: new RegExp(`^/runs/${SEGMENT}/cancel$`) },
];

export class RouteNotAllowedError extends Error {}

export type ApiResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface RelayApi {
  listWorkflows(): Promise<ApiResult<readonly WorkflowSummary[]>>;
  startRun(
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
  ): Promise<ApiResult<TriggerResponse>>;
  getRun(runId: string): Promise<ApiResult<Run>>;
  cancelRun(runId: string): Promise<ApiResult<CancelResponse>>;
}

export interface RelayApiOptions {
  /** An origin, as the config gives it. */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
}

/** The url the request would go to, or a throw when it isn't one of the four routes. */
export function allowedUrl(baseUrl: string, method: string, path: string): URL {
  const url = new URL(path, baseUrl);
  const ok =
    url.origin === new URL(baseUrl).origin &&
    url.search === '' &&
    url.hash === '' &&
    ROUTES.some((r) => r.method === method && r.path.test(url.pathname));
  if (!ok) throw new RouteNotAllowedError(`${method} ${url.pathname} is not an allowed route`);
  return url;
}

export function createRelayApi(options: RelayApiOptions): RelayApi {
  const doFetch = options.fetch ?? fetch;

  async function call<S extends z.ZodType>(
    method: 'GET' | 'POST',
    path: string,
    schema: S,
    body?: unknown,
  ): Promise<ApiResult<z.infer<S>>> {
    const url = allowedUrl(options.baseUrl, method, path);
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs),
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      return {
        ok: false,
        code: timedOut ? 'api_timeout' : 'api_unreachable',
        message: timedOut
          ? `the Relay api did not answer in ${String(options.timeoutMs)} ms`
          : 'the Relay api could not be reached',
      };
    }
    const json: unknown = await res.json().catch(() => undefined);
    if (res.ok) {
      const parsed = schema.safeParse(json);
      return parsed.success
        ? { ok: true, value: parsed.data }
        : {
            ok: false,
            code: 'api_invalid_response',
            message: `the Relay api answered ${String(res.status)} with an unexpected body`,
          };
    }
    const error = ErrorBody.safeParse(json);
    return error.success
      ? { ok: false, code: error.data.error.code, message: error.data.error.message }
      : { ok: false, code: 'api_error', message: `the Relay api answered ${String(res.status)}` };
  }

  const seg = (id: string): string => encodeURIComponent(id);
  return {
    listWorkflows: () => call('GET', '/workflows', WorkflowList),
    startRun: (workflowId, input) =>
      call('POST', `/workflows/${seg(workflowId)}/trigger`, TriggerResponse, { input }),
    getRun: (runId) => call('GET', `/runs/${seg(runId)}`, Run),
    cancelRun: (runId) => call('POST', `/runs/${seg(runId)}/cancel`, CancelResponse),
  };
}
