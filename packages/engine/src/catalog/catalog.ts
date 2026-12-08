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

export const PACK_TRIGGER_TYPES = ['webhook', 'schedule', 'manual'] as const;
type PackTriggerType = (typeof PACK_TRIGGER_TYPES)[number];

/** Started by the change feed when a run of a workflow that names this handler fails (REQ-238). */
export const FAILURE_TRIGGER = 'on_failure';
export const TRIGGER_TYPES = [...PACK_TRIGGER_TYPES, FAILURE_TRIGGER] as const;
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

export function isPackTriggerType(value: string): value is PackTriggerType {
  return value !== FAILURE_TRIGGER && isTriggerType(value);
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

/** `T` is a pack type by default; an extension catalog's specs carry its own type names (REQ-207). */
export interface NodeSpec<T extends string = NodeType> {
  readonly type: T;
  readonly sideEffect: boolean;
  readonly requiresApproval: boolean;
  /** In catalog order, which is the order publish errors report them in. */
  readonly params: ReadonlyMap<string, ParamSpec>;
  readonly requiredParams: readonly string[];
  readonly templatableParams: readonly string[];
  /** Outgoing edges other than `next`; only `condition` has them. */
  readonly branches: readonly Branch[];
}

export interface TriggerSpec<T extends string = TriggerType> {
  readonly type: T;
  readonly config: ReadonlyMap<string, ParamSpec>;
  readonly requiredConfig: readonly string[];
}

export interface Catalog {
  readonly nodeTypes: readonly NodeType[];
  readonly triggerTypes: readonly PackTriggerType[];
  node(type: NodeType): NodeSpec;
  trigger(type: PackTriggerType): TriggerSpec;
}

/** Node types beyond the pack that the engine runs, each only with RELAY_EXT_CATALOG on. */
export const EXTENSION_NODE_TYPES = Object.freeze([
  'code',
  'match_input',
  'wait_event',
  'send_email',
  'agent',
  'call_operation',
  'slack_message',
  'sheets_append_row',
  'airtable_create_record',
  'notion_create_page',
  'airtable_find_records',
  'airtable_update_record',
  'notion_query_pages',
  'notion_update_page',
  'call_workflow',
  'sheets_find_rows',
  'sheets_update_row',
  'retrieve',
] as const);
export type ExtensionNodeType = (typeof EXTENSION_NODE_TYPES)[number];

/**
 * Any type a step can have: a pack node, an extension node when the extension is loaded, or a
 * tool call inside an `agent` node's loop, which is a row of its own but never a node (REQ-286).
 */
export type StepType = NodeType | ExtensionNodeType | 'agent_tool';

const EXTENSION_NODE_TYPE_SET: ReadonlySet<string> = new Set(EXTENSION_NODE_TYPES);

export function isExtensionNodeType(value: string): value is ExtensionNodeType {
  return EXTENSION_NODE_TYPE_SET.has(value);
}

/**
 * The node and trigger types outside the pack that the engine has an executor for. An extension
 * catalog must list exactly these (REQ-207): `code` (REQ-497) and `match_input` (REQ-623).
 */
export interface ExtensionTypes {
  readonly nodes: readonly string[];
  readonly triggers: readonly string[];
}
export const EXTENSION_TYPES: ExtensionTypes = Object.freeze({
  nodes: EXTENSION_NODE_TYPES,
  triggers: Object.freeze([]),
});

/**
 * Specs that sit beside the pack catalog, never inside it: an extension type can't share a name
 * with a pack type, so a pack lookup never sees an extension entry (REQ-207).
 */
export interface ExtensionCatalog {
  readonly nodeTypes: readonly string[];
  readonly triggerTypes: readonly string[];
  has(type: string): boolean;
  node(type: string): NodeSpec<string>;
  trigger(type: string): TriggerSpec<string>;
}

/** What each app loads at startup: the pack catalog always, the extension only with RELAY_EXT_CATALOG. */
export interface LoadedCatalogs {
  readonly pack: Catalog;
  readonly extension: ExtensionCatalog | null;
}
