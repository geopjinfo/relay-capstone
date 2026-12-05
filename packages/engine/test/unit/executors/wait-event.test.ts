import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { MAX_DELAY_SECONDS } from '../../../src/executors/delay.js';
import { resumeWaitEvent, runWaitEvent } from '../../../src/executors/wait-event.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { decideRetry, retryPolicy } from '../../../src/retry/retry-policy.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const packRaw = readPackJson('node_catalog.json');
const on = loadCatalogs(packRaw, { extension: true });
const off = loadCatalogs(packRaw, { extension: false });

const waitParams = {
  event: 'customer.reply',
  key: '{{trigger.body.order_id}}',
  timeout_seconds: 60,
};

function definition(params: Record<string, unknown> = waitParams): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_wait',
    name: 'Wait',
    trigger: { type: 'manual' },
    entry: 'wait',
    limits: { max_steps: 5 },
    nodes: [
      { id: 'wait', type: 'wait_event', params, next: 'after' },
      { id: 'after', type: 'delay', params: { seconds: 0 }, next: null },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function errorsOf(params: Record<string, unknown>) {
  const result = validateDefinition(definition(params), on.pack, { extension: on.extension });
  return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
}

function planned(
  params: Record<string, unknown> = waitParams,
  body: unknown = { order_id: 'ord_1' },
): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_9',
    definition: definition(params),
    catalog: on.pack,
    extension: on.extension,
    stepsExecuted: 0,
    currentNodeId: 'wait',
    openStep: null,
    scope: { trigger: { body }, nodes: {} },
    latestGate: null,
    stepCeiling: 100,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

describe('wait_event node', () => {
  it('REQ-284: publishes only with the extension catalog on', () => {
    expect(validateDefinition(definition(), on.pack, { extension: on.extension }).ok).toBe(true);
    const refused = validateDefinition(definition(), off.pack, { extension: off.extension });
    expect(refused.ok ? [] : refused.errors.map((e) => e.code)).toContain('invalid_node_type');
  });

  it('REQ-284: publish bounds timeout_seconds to 1 second .. 30 days and checks the event name', () => {
    const path = 'nodes.0.params.timeout_seconds';
    expect(errorsOf({ ...waitParams, timeout_seconds: 0 })).toContainEqual([
      'invalid_param_type',
      path,
    ]);
    expect(errorsOf({ ...waitParams, timeout_seconds: MAX_DELAY_SECONDS + 1 })).toContainEqual([
      'invalid_param_type',
      path,
    ]);
    expect(errorsOf({ ...waitParams, timeout_seconds: MAX_DELAY_SECONDS })).toEqual([]);
    expect(errorsOf({ ...waitParams, event: 'has space' })).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.event',
    ]);
    expect(errorsOf({ ...waitParams, event: '{{trigger.body.e}}' })).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.event',
    ]);
    expect(errorsOf({ ...waitParams, on_timeout: 'retry' })).toContainEqual([
      'invalid_enum_value',
      'nodes.0.params.on_timeout',
    ]);
  });

  it('REQ-284: the planner resolves the key template and the step has no idempotency key', () => {
    const step = planned();
    expect(step.input).toMatchObject({
      event: 'customer.reply',
      key: 'ord_1',
      timeout_seconds: 60,
    });
    expect(step.isSideEffect).toBe(false);
    expect(step.idempotencyKey).toBeNull();
    expect(on.extension?.node('wait_event').requiresApproval).toBe(false);
  });

  it('REQ-284: run parks with the event, the resolved key and the timeout in milliseconds', () => {
    expect(runWaitEvent(planned())).toEqual({
      kind: 'wait_event',
      event: 'customer.reply',
      key: 'ord_1',
      timeoutMs: 60_000,
    });
  });

  it('REQ-284: a key that resolves empty or too long fails the step permanently', () => {
    for (const body of [{ order_id: '' }, { order_id: 'x'.repeat(257) }]) {
      const result = runWaitEvent(planned(waitParams, body));
      expect(result).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_request' },
      });
    }
  });

  it('REQ-284: a received event succeeds with its payload; a timeout fails unless on_timeout is continue', () => {
    const at = new Date('2026-12-05T10:00:00.000Z');
    expect(
      resumeWaitEvent(planned(), {
        status: 'received',
        event: 'customer.reply',
        key: 'ord_1',
        payload: { photo: 'p.jpg' },
        receivedAt: at,
      }),
    ).toEqual({
      kind: 'succeeded',
      output: {
        received: true,
        event: 'customer.reply',
        key: 'ord_1',
        payload: { photo: 'p.jpg' },
        received_at: '2026-12-05T10:00:00.000Z',
      },
      next: 'after',
    });
    const timedOut = { status: 'timed_out', event: 'customer.reply', key: 'ord_1' } as const;
    const failed = resumeWaitEvent(planned(), timedOut);
    expect(failed).toMatchObject({ kind: 'failed', error: { code: 'wait_timed_out' } });
    if (failed.kind !== 'failed') throw new Error('expected failure');
    expect(
      decideRetry(failed, 1, retryPolicy({ httpMaxRetries: 3, retryBaseMs: 1, retryCapMs: 1 }))
        .kind,
    ).toBe('give_up');
    expect(resumeWaitEvent(planned({ ...waitParams, on_timeout: 'continue' }), timedOut)).toEqual({
      kind: 'succeeded',
      output: {
        received: false,
        event: 'customer.reply',
        key: 'ord_1',
        payload: null,
        received_at: null,
      },
      next: 'after',
    });
  });
});
