import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import { nextOf, type NodeExecutor } from './executor.js';

/**
 * The longest delay a definition may ask for: 30 days (REQ-209b, D-274). Postgres refuses an
 * interval past about 178 million years, and a checkpoint that fails on every claim would retry
 * the run forever, so publish rejects more and the executor fails the step cleanly.
 */
export const MAX_DELAY_SECONDS = 2_592_000;

/** Parks the step; the checkpoint writes resume_at = now() + delayMs once, on the database clock (SAD 9f, D-058). */
export function runDelay(step: PlannedStep): StepResult {
  const seconds = Number(step.input['seconds']);
  // A snapshot taken before the publish bound existed can still carry a larger value.
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_DELAY_SECONDS) {
    return {
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'invalid_request',
        message: `delay.seconds must be between 0 and ${String(MAX_DELAY_SECONDS)} (30 days)`,
      },
    };
  }
  return { kind: 'wait_until', delayMs: Math.round(seconds * 1000) };
}

/** A waiting delay row whose resume_at has passed: done, output {}, and it doesn't count again. */
export function resumeDelay(step: PlannedStep): StepResult {
  return { kind: 'succeeded', output: {}, next: nextOf(step) };
}

export const delayExecutor: NodeExecutor = {
  type: 'delay',
  execute: (step) => Promise.resolve(runDelay(step)),
};
