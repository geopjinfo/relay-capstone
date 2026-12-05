import type { PlannedStep } from '../planner/plan-next-step.js';
import type { StepResult } from '../types.js';
import { MAX_DELAY_SECONDS } from './delay.js';
import { nextOf, type NodeExecutor } from './executor.js';

/** An event name: what a sender posts and a step waits for (REQ-284). The migration checks the same. */
export const EVENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The longest correlation key, in characters; the waitpoints table checks the same. */
export const MAX_WAIT_KEY_LENGTH = 256;

/** How a waitpoint ended, as the worker read it after its settle (REQ-284). */
export type WaitpointOutcome =
  | {
      readonly status: 'received';
      readonly event: string;
      readonly key: string;
      readonly payload: unknown;
      readonly receivedAt: Date;
    }
  | { readonly status: 'timed_out'; readonly event: string; readonly key: string };

function invalid(message: string): StepResult {
  return { kind: 'failed', class: 'permanent', error: { code: 'invalid_request', message } };
}

/**
 * Parks the step until an event named `event` arrives with this `key`, or `timeout_seconds` pass.
 * The checkpoint writes the waitpoint and the deadline on the database clock, as delay does.
 */
export function runWaitEvent(step: PlannedStep): StepResult {
  const event = step.input['event'];
  const key = step.input['key'];
  const seconds = Number(step.input['timeout_seconds']);
  // Publish checks all three; a snapshot from before those checks can still carry a bad value.
  if (typeof event !== 'string' || !EVENT_NAME_PATTERN.test(event)) {
    return invalid(
      'wait_event.event must be 1 to 128 letters, digits, dots, colons, dashes or underscores',
    );
  }
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_WAIT_KEY_LENGTH) {
    return invalid(`wait_event.key must resolve to 1 to ${String(MAX_WAIT_KEY_LENGTH)} characters`);
  }
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_DELAY_SECONDS) {
    return invalid(
      `wait_event.timeout_seconds must be between 1 and ${String(MAX_DELAY_SECONDS)} (30 days)`,
    );
  }
  return { kind: 'wait_event', event, key, timeoutMs: Math.round(seconds * 1000) };
}

/**
 * The result of a waiting row whose waitpoint has settled. A timeout fails the step unless the
 * node says `on_timeout: continue`, so a flow that never branches on `received` can't run on
 * with a missing event by accident (D-1190).
 */
export function resumeWaitEvent(step: PlannedStep, outcome: WaitpointOutcome): StepResult {
  if (outcome.status === 'received') {
    return {
      kind: 'succeeded',
      output: {
        received: true,
        event: outcome.event,
        key: outcome.key,
        payload: outcome.payload,
        received_at: outcome.receivedAt.toISOString(),
      },
      next: nextOf(step),
    };
  }
  if (step.input['on_timeout'] === 'continue') {
    return {
      kind: 'succeeded',
      output: {
        received: false,
        event: outcome.event,
        key: outcome.key,
        payload: null,
        received_at: null,
      },
      next: nextOf(step),
    };
  }
  return {
    kind: 'failed',
    class: 'permanent',
    error: {
      code: 'wait_timed_out',
      message: `no ${outcome.event} event for key ${outcome.key} arrived before the timeout`,
    },
  };
}

export const waitEventExecutor: NodeExecutor = {
  type: 'wait_event',
  execute: (step) => Promise.resolve(runWaitEvent(step)),
};
