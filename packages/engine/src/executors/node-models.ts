/**
 * Per-node model choice from the worker's provider config (REQ-289, D-1505). The workflow
 * definition never names a model; the operator maps `{workflow_id}/{node_id}` to one.
 */
export interface NodeModels {
  /** `{workflow_id}/{node_id}` to the model that node's calls ask for. */
  readonly byNode: ReadonlyMap<string, string>;
  /** Every model a node may be given. The worker puts AI_MODEL in it. */
  readonly allowed: ReadonlySet<string>;
}

export function nodeModelKey(workflowId: string, nodeId: string): string {
  return `${workflowId}/${nodeId}`;
}

/** The model a node's calls ask for; `ok: false` when it isn't on the allowlist. */
export function modelFor(
  models: NodeModels | undefined,
  fallback: string,
  workflowId: string,
  nodeId: string,
): { readonly ok: boolean; readonly model: string } {
  const chosen = models?.byNode.get(nodeModelKey(workflowId, nodeId));
  if (models === undefined || chosen === undefined) return { ok: true, model: fallback };
  return { ok: models.allowed.has(chosen), model: chosen };
}
