import createClient, { type Client, type Middleware } from 'openapi-fetch';
import type { paths } from './generated/api.js';

export type { paths } from './generated/api.js';

type Method = 'get' | 'post' | 'put' | 'delete';

/** The JSON body a route takes, such as `RequestBody<'/workflows', 'post'>`. */
export type RequestBody<P extends keyof paths, M extends Method> =
  paths[P] extends Record<M, { requestBody?: { content: { 'application/json': infer B } } }>
    ? B
    : never;

/** The JSON body a route answers with for one status, such as `ResponseBody<'/runs/{runId}', 'get', 200>`. */
export type ResponseBody<P extends keyof paths, M extends Method, S extends number> =
  paths[P] extends Record<M, { responses: Record<S, { content: { 'application/json': infer B } }> }>
    ? B
    : never;

export interface RelayClientOptions {
  /** The api's origin, such as `http://localhost:8080`; a trailing slash is ignored. */
  readonly baseUrl: string;
  /** Sent as `Authorization: Bearer`: the demo token or an API key. */
  readonly token?: string;
  /** Replaces the global fetch, for tests or a custom agent. */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** Extra headers on every request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Typed by path, method, params, body and every declared response (REQ-228). */
export type RelayClient = Client<paths>;

const bearer = (token: string): Middleware => ({
  onRequest({ request }) {
    request.headers.set('authorization', `Bearer ${token}`);
    return request;
  },
});

/**
 * A client for the Relay api, generated from the committed production OpenAPI document. Calls
 * resolve to `{ data, error, response }` and never throw on an HTTP error status.
 */
export function createRelayClient(opts: RelayClientOptions): RelayClient {
  const client = createClient<paths>({
    baseUrl: opts.baseUrl.replace(/\/+$/, ''),
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
    ...(opts.headers === undefined ? {} : { headers: { ...opts.headers } }),
  });
  if (opts.token !== undefined) client.use(bearer(opts.token));
  return client;
}

export {
  ai,
  approval,
  condition,
  delay,
  httpRequest,
  notify,
  orderAction,
  step,
  type AiParams,
  type ApprovalParams,
  type ConditionOp,
  type ConditionParams,
  type DelayParams,
  type HttpMethod,
  type HttpRequestParams,
  type NotifyParams,
  type OrderActionParams,
  type Params,
  type Step,
} from './definition/nodes.js';
export {
  checkDefinition,
  defineWorkflow,
  DefinitionError,
  ref,
  RelayApiError,
  type Branches,
  type Edges,
  type Limits,
  type Trigger,
  type ValidateResult,
  type WorkflowDefinition,
  type WorkflowSpec,
} from './definition/workflow.js';
export { manual, schedule, webhook } from './definition/triggers.js';
