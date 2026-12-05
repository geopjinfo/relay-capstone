import { isNodeType, type Catalog, type ExtensionCatalog, type NodeSpec } from '@relay/engine';

/**
 * Every node type the running profile offers, as the compiler sees it: the pack catalog always,
 * then the extension catalog when RELAY_EXT_CATALOG loaded one (REQ-560). Pack types keep their
 * catalog order and come first, so the graded digest doesn't move.
 */
// Marks the view, so a pack Catalog that ever gains a `pack` field can't pass for one.
const ACTIVE: unique symbol = Symbol('ActiveCatalog');

export interface ActiveCatalog {
  readonly [ACTIVE]: true;
  readonly pack: Catalog;
  readonly extension: ExtensionCatalog | null;
  readonly nodeTypes: readonly string[];
  /** The spec for a pack or extension node type, or undefined for anything else. */
  nodeSpec(type: string): NodeSpec<string> | undefined;
  /** Types whose spec sets requires_approval, in nodeTypes order. */
  readonly sensitiveTypes: readonly string[];
}

export function activeCatalog(
  pack: Catalog,
  extension: ExtensionCatalog | null = null,
): ActiveCatalog {
  const extTypes = extension?.nodeTypes ?? [];
  const nodeTypes = Object.freeze([...pack.nodeTypes, ...extTypes]);
  const nodeSpec = (type: string): NodeSpec<string> | undefined => {
    if (isNodeType(type)) return pack.node(type);
    // `has` also matches extension triggers, so check the node list itself.
    return extension !== null && extTypes.includes(type) ? extension.node(type) : undefined;
  };
  return Object.freeze({
    [ACTIVE]: true as const,
    pack,
    extension,
    nodeTypes,
    nodeSpec,
    sensitiveTypes: Object.freeze(nodeTypes.filter((t) => nodeSpec(t)?.requiresApproval === true)),
  });
}

/** Public entry points take the pack catalog alone (graded) or the full view. */
export type CatalogInput = Catalog | ActiveCatalog;

export function asActive(input: CatalogInput): ActiveCatalog {
  return ACTIVE in input ? input : activeCatalog(input);
}
