import { DomainError } from '../errors.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';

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

/** Node id to model: the run's choices, pinned on the run at its first claim (D-1506). */
export type ModelPin = Readonly<Record<string, string>>;

export function nodeModelKey(workflowId: string, nodeId: string): string {
  return `${workflowId}/${nodeId}`;
}

/** The choices for one workflow's nodes, as a run of it pins them. */
export function pinFor(models: NodeModels, workflowId: string): ModelPin {
  const prefix = nodeModelKey(workflowId, '');
  const pin: Record<string, string> = {};
  for (const [key, model] of models.byNode) {
    if (key.startsWith(prefix)) pin[key.slice(prefix.length)] = model;
  }
  return pin;
}

/**
 * The model a node's calls ask for, from the run's pin; `ok: false` when the allowlist no longer
 * has it. No allowlist means the feature is off and every call asks for the default.
 */
export function modelFor(
  allowed: ReadonlySet<string> | undefined,
  fallback: string,
  pin: ModelPin | undefined,
  nodeId: string,
): { readonly ok: boolean; readonly model: string } {
  // Own keys only, so a node called `constructor` can't read Object.prototype.
  const chosen =
    allowed === undefined || pin === undefined || !Object.hasOwn(pin, nodeId)
      ? undefined
      : pin[nodeId];
  if (allowed === undefined || chosen === undefined) return { ok: true, model: fallback };
  return { ok: allowed.has(chosen), model: chosen };
}

export function modelNotAllowed(nodeId: string, model: string): StepResult {
  return {
    kind: 'failed',
    class: 'permanent',
    error: {
      code: 'ai_model_not_allowed',
      message: `node ${nodeId} asks for model '${model}', which the provider config doesn't allow`,
    },
  };
}

/**
 * The model one step's calls ask for, for the `ai` node and each agent turn alike. With the
 * feature on, a missing run pin is a wiring bug, so it throws rather than fall back to AI_MODEL.
 */
export function stepModel(
  allowed: ReadonlySet<string> | undefined,
  fallback: string,
  step: PlannedStep,
  pin: ModelPin | undefined,
): { readonly ok: boolean; readonly model: string } {
  if (allowed === undefined) return { ok: true, model: fallback };
  if (pin === undefined) {
    throw new DomainError(
      'unreachable',
      `${step.nodeType} step ${String(step.stepSeq)} has per-node models on but no pinned models for its run`,
    );
  }
  return modelFor(allowed, fallback, pin, step.node.id);
}
