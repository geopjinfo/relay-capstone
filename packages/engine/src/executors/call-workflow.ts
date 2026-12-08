import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import { MAX_DELAY_SECONDS } from './delay.js';
import { nextOf, type NodeExecutor } from './executor.js';
import type { WaitpointOutcome } from './wait-event.js';

/**
 * The event name a call_workflow step's waitpoint records (REQ-285). The waitpoint's kind is
 * `child_run`, and event deliveries match `event` rows only, so only the child's own end can
 * settle it, whatever name a sender posts.
 */
export const CHILD_RUN_EVENT = 'relay:child_run';

/** How deep calls may nest: a run started by a call_workflow step of a depth-3 run is refused. */
export const MAX_CALL_DEPTH = 3;

/** A workflow id as publish accepts one; call_workflow's target is never templated. */
export const CALLED_WORKFLOW_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/;

/** What the child's end delivers to its parent's waitpoint (REQ-285). */
export interface ChildRunResult {
  readonly run_id: string | null;
  /** `refused` when no child could be started, such as a missing or unpublished workflow. */
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'refused';
  readonly output: unknown;
  /** The child's output was past the size cap, so `output` is null. */
  readonly output_truncated?: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
}

function invalid(message: string): StepResult {
  return { kind: 'failed', class: 'permanent', error: { code: 'invalid_request', message } };
}

/**
 * Parks the step on a `child_run` waitpoint that names the workflow and its input. The worker
 * never starts the child: the api's child-run router does, through the trigger service, keyed
 * by (parent run, step_seq), so a reclaimed parent never starts a second one.
 */
export function runCallWorkflow(step: PlannedStep): StepResult {
  const workflowId = step.input['workflow_id'];
  const input = step.input['input'] ?? {};
  const seconds = Number(step.input['timeout_seconds']);
  // Publish checks these; a snapshot from before those checks can still carry a bad value.
  if (typeof workflowId !== 'string' || !CALLED_WORKFLOW_ID.test(workflowId)) {
    return invalid('call_workflow.workflow_id must be a workflow id');
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return invalid('call_workflow.input must resolve to a JSON object');
  }
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_DELAY_SECONDS) {
    return invalid(
      `call_workflow.timeout_seconds must be between 1 and ${String(MAX_DELAY_SECONDS)} (30 days)`,
    );
  }
  return {
    kind: 'wait_event',
    event: CHILD_RUN_EVENT,
    key: workflowId,
    timeoutMs: Math.round(seconds * 1000),
    child: { workflowId, input },
  };
}

const isText = (v: unknown): v is string => typeof v === 'string';

/** The router writes the payload, but a resume reads every field it uses before trusting it. */
function isChildRunResult(value: unknown): value is ChildRunResult {
  if (typeof value !== 'object' || value === null) return false;
  const status: unknown = Reflect.get(value, 'status');
  const runId: unknown = Reflect.get(value, 'run_id');
  const error: unknown = Reflect.get(value, 'error');
  return (
    (status === 'succeeded' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'refused') &&
    (runId === null || isText(runId)) &&
    (error === null ||
      (typeof error === 'object' &&
        isText(Reflect.get(error, 'code')) &&
        isText(Reflect.get(error, 'message'))))
  );
}

/**
 * The step's result once its waitpoint settled. A child that didn't succeed fails the step
 * unless the node says `on_failure: continue`; a timeout always fails it, since the parent
 * can't know what the child still does (the router cancels the child then).
 */
export function resumeCallWorkflow(step: PlannedStep, outcome: WaitpointOutcome): StepResult {
  const workflowId = String(step.input['workflow_id']);
  if (outcome.status === 'timed_out') {
    return {
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'child_run_timed_out',
        message: `the ${workflowId} run didn't end before the timeout`,
      },
    };
  }
  const child = outcome.payload;
  if (!isChildRunResult(child)) {
    return {
      kind: 'failed',
      class: 'permanent',
      error: { code: 'child_run_failed', message: `the ${workflowId} run sent no usable result` },
    };
  }
  const output = {
    run_id: child.run_id,
    status: child.status,
    output: child.status === 'succeeded' ? child.output : null,
    ...(child.output_truncated === true ? { output_truncated: true } : {}),
    error: child.error,
  };
  if (child.status === 'succeeded' || step.input['on_failure'] === 'continue') {
    return { kind: 'succeeded', output, next: nextOf(step) };
  }
  return {
    kind: 'failed',
    class: 'permanent',
    error: {
      code: child.status === 'refused' ? 'child_run_refused' : 'child_run_failed',
      message:
        child.status === 'refused'
          ? `the ${workflowId} run couldn't start: ${child.error?.message ?? 'refused'}`
          : `the ${workflowId} run ended ${child.status}${child.error === null ? '' : `: ${child.error.code}`}`,
    },
  };
}

export const callWorkflowExecutor: NodeExecutor = {
  type: 'call_workflow',
  execute: (step) => Promise.resolve(runCallWorkflow(step)),
};
