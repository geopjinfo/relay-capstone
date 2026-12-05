import type { RunState, StepRecord } from '@relay/db';
import {
  definitionConnectionNames,
  definitionSecretNames,
  isNodeType,
  stepSpec,
  type Catalog,
  type ExtensionCatalog,
} from '@relay/engine';

export type RecoveryStep = Pick<
  StepRecord,
  | 'nodeId'
  | 'nodeType'
  | 'stepSeq'
  | 'status'
  | 'idempotencyKey'
  | 'approvalMessage'
  | 'dispatchState'
>;

type Source = Pick<
  RunState,
  | 'status'
  | 'snapshot'
  | 'stepsExecuted'
  | 'currentNodeId'
  | 'error'
  | 'workflowVersion'
  | 'secretPins'
  | 'connectionPins'
  | 'recoveryContinuation'
>;

type Occurrence = { node_id: string; step_seq: number };
type Refusal = { outcome: 'ineligible'; reason: string };

interface Eligible {
  outcome: 'eligible';
  restart: Occurrence;
  carried_step_count: number;
  gate: (Occurrence & { action: 'reask' | 'restart' }) | null;
  skipped_effects: Occurrence[];
  remaining_steps: number;
  continuation_node_id?: string;
  continuation: NonNullable<RunState['recoveryContinuation']> | null;
}

const occurrence = (step: RecoveryStep): Occurrence => ({
  node_id: step.nodeId,
  step_seq: step.stepSeq,
});

export const recoveryRefusal = (reason: string): Refusal => ({ outcome: 'ineligible', reason });

export function planRecovery(
  run: Source,
  steps: readonly RecoveryStep[],
  catalog: Catalog,
  ceiling: number,
  // RELAY_EXT_CATALOG: a `code` step is a known step only when the extension lists it (D-1220).
  extension: ExtensionCatalog | null = null,
): Refusal | Eligible {
  const specOf = (type: string) =>
    isNodeType(type) && !catalog.nodeTypes.includes(type)
      ? undefined
      : stepSpec(catalog, extension, type);
  if (run.status !== 'failed') return recoveryRefusal('run_not_failed');
  const failed = steps.at(-1);
  const nodes = new Map(run.snapshot.nodes.map((node) => [node.id, node]));
  if (
    failed?.status !== 'failed' ||
    failed.stepSeq !== run.stepsExecuted ||
    failed.nodeId !== run.currentNodeId ||
    (run.error?.node_id !== undefined && run.error.node_id !== failed.nodeId) ||
    run.error?.code === 'max_steps_exceeded' ||
    steps.some(
      (step, i) =>
        step.stepSeq !== i + 1 ||
        nodes.get(step.nodeId)?.type !== step.nodeType ||
        specOf(step.nodeType) === undefined ||
        (i < steps.length - 1 && step.status !== 'succeeded'),
    )
  ) {
    return recoveryRefusal('invalid_boundary');
  }
  if (run.workflowVersion == null) return recoveryRefusal('missing_workflow_version');
  if (definitionSecretNames(run.snapshot).some((name) => !Object.hasOwn(run.secretPins, name))) {
    return recoveryRefusal('missing_secret_pin');
  }
  // A recovered run sends what the source pinned (REQ-460); without a pin it would send nothing.
  const connectionPins = run.connectionPins ?? {};
  if (definitionConnectionNames(run.snapshot).some((n) => !Object.hasOwn(connectionPins, n))) {
    return recoveryRefusal('missing_connection_pin');
  }
  if (failed.idempotencyKey !== null && failed.dispatchState !== 'no_effect') {
    return recoveryRefusal('unknown_dispatch_outcome');
  }

  const prefix = steps.slice(0, -1);
  const sensitive = (step: RecoveryStep): boolean =>
    specOf(step.nodeType)?.requiresApproval === true;
  const skipped = prefix.filter(sensitive);
  const lastGate = prefix.findLast((step) => step.nodeType === 'approval');
  const reask =
    lastGate !== undefined && lastGate.stepSeq > (skipped.at(-1)?.stepSeq ?? 0) ? lastGate : null;

  let gate: Eligible['gate'] = null;
  let continuation: Eligible['continuation'] = null;
  if (failed.nodeType === 'approval') {
    gate = { ...occurrence(failed), action: 'restart' };
    const prior = run.recoveryContinuation;
    if (prior?.gateStepSeq === failed.stepSeq) {
      if (prior.gateNodeId !== failed.nodeId || !nodes.has(prior.targetNodeId)) {
        return recoveryRefusal('invalid_boundary');
      }
      continuation = prior;
    }
  } else if (reask !== null) {
    if (reask.approvalMessage === undefined) return recoveryRefusal('missing_approval_message');
    gate = { ...occurrence(reask), action: 'reask' };
    continuation = {
      gateStepSeq: failed.stepSeq,
      gateNodeId: reask.nodeId,
      message: reask.approvalMessage,
      targetNodeId: failed.nodeId,
    };
  } else if (sensitive(failed)) {
    return recoveryRefusal('fresh_approval_required');
  }

  const remaining =
    Math.min(run.snapshot.limits.max_steps, ceiling) -
    prefix.length -
    (continuation === null ? 1 : 2);
  if (remaining < 0) return recoveryRefusal('step_cap');
  return {
    outcome: 'eligible',
    restart: occurrence(failed),
    carried_step_count: prefix.length,
    gate,
    skipped_effects: skipped.map(occurrence),
    remaining_steps: remaining,
    ...(failed.nodeType === 'approval' && continuation !== null
      ? { continuation_node_id: continuation.targetNodeId }
      : {}),
    continuation,
  };
}
