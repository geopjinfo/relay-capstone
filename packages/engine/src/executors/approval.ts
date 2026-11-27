import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import { nextOf, type NodeExecutor } from './executor.js';

/** Parks the run in waiting_approval; the checkpoint inserts the pending approvals row bound to this step_seq (D-020). */
export function runApproval(step: PlannedStep): StepResult {
  return { kind: 'wait_approval', message: String(step.input['message']) };
}

/**
 * Resumes a waiting gate row after approve. Only an approved row reaches here: reject and cancel
 * end the run in the api (SAD 9d), so a worker never resumes those.
 */
export function resumeApproval(
  step: PlannedStep,
  decision: { readonly decidedBy: string },
): StepResult {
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
