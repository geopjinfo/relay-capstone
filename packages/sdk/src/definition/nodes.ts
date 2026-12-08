/** JSON params as the definition carries them; the server checks them against the catalog at publish. */
export type Params = Readonly<Record<string, unknown>>;

/**
 * One node before it has an id or edges. `branches` is true only for `condition`, the one node
 * type with `on_true` and `on_false` instead of `next`.
 */
export interface Step<T extends string = string, B extends boolean = boolean> {
  readonly type: T;
  readonly params: Params;
  readonly branches: B;
}

// Each factory types the catalog's params (pack/data/node_catalog.json) and still lets later
// params through, such as the `model` of an ai step or the `success_statuses` of an http_request.
type Open<P> = P & Params;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type ConditionOp = 'equals' | 'not_equals' | 'greater_than' | 'less_than' | 'contains';

export interface HttpRequestParams {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers?: Params;
  readonly body?: Params;
}
export interface ConditionParams {
  readonly left: string;
  readonly op: ConditionOp;
  readonly right: string;
}
export interface DelayParams {
  readonly seconds: number;
}
export interface NotifyParams {
  readonly channel: 'email' | 'chat';
  readonly to: string;
  readonly subject?: string;
  readonly message: string;
}
export interface AiParams {
  readonly prompt: string;
  /** JSON Schema 2020-12; use enums so the model can only pick declared values. */
  readonly output_schema: Params;
}
export interface ApprovalParams {
  readonly message: string;
}
export interface OrderActionParams {
  readonly action: 'refund' | 'replacement';
  readonly order_id: string;
  readonly amount_usd?: number;
}

const linear = <T extends string>(type: T, params: Params): Step<T, false> => ({
  type,
  params,
  branches: false,
});

export const httpRequest = (params: Open<HttpRequestParams>): Step<'http_request', false> =>
  linear('http_request', params);
export const condition = (params: Open<ConditionParams>): Step<'condition', true> => ({
  type: 'condition',
  params,
  branches: true,
});
export const delay = (params: Open<DelayParams>): Step<'delay', false> => linear('delay', params);
export const notify = (params: Open<NotifyParams>): Step<'notify', false> =>
  linear('notify', params);
export const ai = (params: Open<AiParams>): Step<'ai', false> => linear('ai', params);
export const approval = (params: Open<ApprovalParams>): Step<'approval', false> =>
  linear('approval', params);
export const orderAction = (params: Open<OrderActionParams>): Step<'order_action', false> =>
  linear('order_action', params);

/**
 * Any other node type, such as an extension catalog node, with untyped params. A `condition`
 * goes through `condition()` instead, so its two branches are checked.
 */
export function step<T extends string>(
  type: T extends 'condition' ? never : T,
  params: Params = {},
): Step<T, false> {
  return linear(type, params);
}
