import {
  nodeLookup,
  type Catalog,
  type ExtensionCatalog,
  type WorkflowDefinition,
} from '@relay/engine';

/** What a caller can tell about a workflow from its definition alone (REQ-621). */
export interface WorkflowFacts {
  readonly needsApproval: boolean;
  /** Side-effect node types, sorted, each once. */
  readonly sideEffects: readonly string[];
  readonly aiSteps: number;
}

export function workflowFacts(
  def: WorkflowDefinition,
  catalog: Catalog,
  extension: ExtensionCatalog | null = null,
): WorkflowFacts {
  // Extension types too (REQ-623), so a future extension side effect is named here.
  const nodes = nodeLookup(catalog, extension);
  const sideEffects = new Set<string>();
  let needsApproval = false;
  let aiSteps = 0;
  for (const node of def.nodes) {
    if (node.type === 'approval') needsApproval = true;
    if (node.type === 'ai') aiSteps += 1;
    // A published definition only holds catalog types, but a row is data: skip what isn't one.
    if (!nodes.has(node.type) || !nodes.node(node.type).sideEffect) continue;
    // The engine treats a GET as a read with no key (plan-next-step), so discovery does too.
    if (node.type === 'http_request' && node.params?.['method'] === 'GET') continue;
    sideEffects.add(node.type);
  }
  return { needsApproval, sideEffects: [...sideEffects].sort(), aiSteps };
}

/** The route that starts a run of this trigger type, or null when only the scheduler can. */
export function triggerPath(id: string, type: string): string | null {
  const encoded = encodeURIComponent(id);
  if (type === 'webhook') return `/hooks/${encoded}`;
  if (type === 'manual') return `/workflows/${encoded}/trigger`;
  return null;
}
