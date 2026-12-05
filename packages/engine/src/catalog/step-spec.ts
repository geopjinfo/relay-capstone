import {
  isExtensionNodeType,
  isNodeType,
  type Catalog,
  type ExtensionCatalog,
  type NodeSpec,
  type StepType,
} from './catalog.js';

/**
 * The spec a node of `type` runs under: the pack's, or the extension's when it is loaded
 * (REQ-207, REQ-497). With no extension this is exactly the pack lookup, so graded is unchanged.
 */
export function stepSpec(
  pack: Catalog,
  extension: ExtensionCatalog | null | undefined,
  type: string,
): NodeSpec<StepType> | undefined {
  if (isNodeType(type)) return pack.node(type);
  if (extension === null || extension === undefined) return undefined;
  if (!isExtensionNodeType(type) || !extension.nodeTypes.includes(type)) return undefined;
  return { ...extension.node(type), type };
}
