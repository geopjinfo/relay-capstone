import { DomainError } from '../errors.js';
import type { GateRow } from '../gate/gate.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import { nextOf, type NodeExecutor } from './executor.js';

/** Parks the run in waiting_approval; the checkpoint inserts the pending approvals row bound to this step_seq (D-020). */
export function runApproval(step: PlannedStep): StepResult {
  return { kind: 'wait_approval', message: String(step.input['message']) };
}

/**
 * Resumes a waiting gate row after approve, reading the decision from its approvals row. Reject and
 * cancel end the run in the api (SAD 9d), so anything but this step's approved row is a worker bug.
 */
export function resumeApproval(
  step: PlannedStep,
  gate: GateRow,
  decision: { readonly decidedBy: string },
): StepResult {
  if (gate.runId !== step.runId || gate.stepSeq !== step.stepSeq || gate.status !== 'approved') {
    throw new DomainError(
      'unreachable',
      `approval step ${String(step.stepSeq)} resumed with a ${gate.status} row for step ${String(gate.stepSeq)}`,
    );
  }
  return {
    kind: 'succeeded',
    output: { decision: 'approved', decided_by: decision.decidedBy },
    next: nextOf(step),
  };
}

export const approvalExecutor: NodeExecutor = {
  type: 'approval',
  execute: (step) => Promise.resolve(runApproval(step)),
};
