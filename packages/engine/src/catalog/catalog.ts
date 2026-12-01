import { DomainError } from '../errors.js';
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

/**
 * Node types outside the pack that the engine has an executor for (REQ-207, REQ-623). They run
 * only when RELAY_EXT_CATALOG loads the extension catalog, which graded never does.
 */
export const EXT_NODE_TYPES = ['match_input', 'send_email'] as const;
export type ExtNodeType = (typeof EXT_NODE_TYPES)[number];

/** A node type the engine can run: a pack type always, an extension type when loaded. */
export type RunnableType = NodeType | ExtNodeType;

export const TRIGGER_TYPES = ['webhook', 'schedule', 'manual'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const PARAM_TYPES = ['string', 'number', 'object'] as const;
export type ParamType = (typeof PARAM_TYPES)[number];

export const BRANCHES = ['on_true', 'on_false'] as const;
export type Branch = (typeof BRANCHES)[number];

const NODE_TYPE_SET: ReadonlySet<string> = new Set(NODE_TYPES);
const TRIGGER_TYPE_SET: ReadonlySet<string> = new Set(TRIGGER_TYPES);
const EXT_NODE_TYPE_SET: ReadonlySet<string> = new Set(EXT_NODE_TYPES);

export function isExtNodeType(value: string): value is ExtNodeType {
  return EXT_NODE_TYPE_SET.has(value);
}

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
  readonly triggerTypes: readonly TriggerType[];
  node(type: NodeType): NodeSpec;
  trigger(type: TriggerType): TriggerSpec;
}

/**
 * The node and trigger types outside the pack that the engine has an executor for. An extension
 * catalog must list exactly these. Empty until the first extension node is built (REQ-207).
 */
export interface ExtensionTypes {
  readonly nodes: readonly string[];
  readonly triggers: readonly string[];
}
export const EXTENSION_TYPES: ExtensionTypes = Object.freeze({
  nodes: EXT_NODE_TYPES,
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

/**
 * The node specs a run or a publish can use: the pack's, plus the extension's when it is loaded.
 * With no extension this answers exactly as the pack catalog does, so graded is unchanged.
 */
export interface NodeLookup {
  has(type: string): type is RunnableType;
  node(type: RunnableType): NodeSpec<RunnableType>;
}

export function nodeLookup(pack: Catalog, extension: ExtensionCatalog | null): NodeLookup {
  const extHas = (type: string): type is ExtNodeType =>
    extension !== null && isExtNodeType(type) && extension.has(type);
  return {
    has: (type): type is RunnableType => isNodeType(type) || extHas(type),
    node: (type) => {
      if (isNodeType(type)) return pack.node(type);
      if (extension === null || !extHas(type)) {
        throw new DomainError('unreachable', `no extension catalog serves node type ${type}`);
      }
      return { ...extension.node(type), type };
    },
  };
}
