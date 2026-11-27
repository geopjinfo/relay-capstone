// The engine has one executor per type, so the catalog must list exactly these (pack/data/node_catalog.json).
export const NODE_TYPES = [
  'http_request',
  'condition',
  'delay',
  'notify',
  'ai',
  'approval',
  'order_action',
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const TRIGGER_TYPES = ['webhook', 'schedule', 'manual'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const PARAM_TYPES = ['string', 'number', 'object'] as const;
export type ParamType = (typeof PARAM_TYPES)[number];

export const BRANCHES = ['on_true', 'on_false'] as const;
export type Branch = (typeof BRANCHES)[number];

const NODE_TYPE_SET: ReadonlySet<string> = new Set(NODE_TYPES);
const TRIGGER_TYPE_SET: ReadonlySet<string> = new Set(TRIGGER_TYPES);

export function isNodeType(value: string): value is NodeType {
  return NODE_TYPE_SET.has(value);
}

export function isTriggerType(value: string): value is TriggerType {
  return TRIGGER_TYPE_SET.has(value);
}

export interface ParamSpec {
  readonly name: string;
  readonly type: ParamType;
  readonly required: boolean;
  /** Only templatable params are scanned for `{{...}}`; the rest are used as written. */
  readonly templatable: boolean;
  /** Allowed values, or null when the param takes any value of its type. */
  readonly enum: readonly string[] | null;
}

export interface NodeSpec {
  readonly type: NodeType;
  readonly sideEffect: boolean;
  readonly requiresApproval: boolean;
  /** In catalog order, which is the order publish errors report them in. */
  readonly params: ReadonlyMap<string, ParamSpec>;
  readonly requiredParams: readonly string[];
  readonly templatableParams: readonly string[];
  /** Outgoing edges other than `next`; only `condition` has them. */
  readonly branches: readonly Branch[];
}

export interface TriggerSpec {
  readonly type: TriggerType;
  readonly config: ReadonlyMap<string, ParamSpec>;
  readonly requiredConfig: readonly string[];
}

export interface Catalog {
  readonly nodeTypes: readonly NodeType[];
  readonly triggerTypes: readonly TriggerType[];
  node(type: NodeType): NodeSpec;
  trigger(type: TriggerType): TriggerSpec;
}
