import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import { nextOf, type NodeExecutor } from './executor.js';

/** Parks the step; the checkpoint writes resume_at = now() + delayMs once, on the database clock (SAD 9f, D-058). */
export function runDelay(step: PlannedStep): StepResult {
  const seconds = Number(step.input['seconds']);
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
