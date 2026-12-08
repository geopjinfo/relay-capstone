import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  CHILD_RUN_EVENT,
  callWorkflowExecutor,
  resumeCallWorkflow,
  runCallWorkflow,
} from '../../../src/executors/call-workflow.js';
import { MAX_DELAY_SECONDS } from '../../../src/executors/delay.js';
import { EXTENSION_STEP_FEATURES } from '../../../src/features/engine-features.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import { decideRetry, retryPolicy } from '../../../src/retry/retry-policy.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const packRaw = readPackJson('node_catalog.json');
const on = loadCatalogs(packRaw, { extension: true });
const omitted = loadCatalogs(packRaw, { extension: true, omitNodeTypes: ['call_workflow'] });

const callParams = {
  workflow_id: 'wf_onboard_laptop',
  input: { employee: '{{trigger.body.email}}', start: '{{trigger.body.start}}' },
  timeout_seconds: 3600,
};

function definition(params: Record<string, unknown> = callParams): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_onboard',
    name: 'Onboard',
    trigger: { type: 'manual' },
    entry: 'laptop',
    limits: { max_steps: 5 },
    nodes: [
      { id: 'laptop', type: 'call_workflow', params, next: 'after' },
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

function planned(params: Record<string, unknown> = callParams): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_9',
    definition: definition(params),
    catalog: on.pack,
    extension: on.extension,
    stepsExecuted: 0,
    currentNodeId: 'laptop',
    openStep: null,
    scope: { trigger: { body: { email: 'a@b.test', start: '2027-01-04' } }, nodes: {} },
    latestGate: null,
    stepCeiling: 100,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

const received = (payload: unknown) =>
  ({
    status: 'received',
    event: CHILD_RUN_EVENT,
    key: 'wf_onboard_laptop',
    payload,
    receivedAt: new Date('2026-12-08T10:00:00.000Z'),
  }) as const;

describe('call_workflow node', () => {
  it('REQ-285: publishes only when the extension catalog lists it, which RELAY_SUBWORKFLOWS decides', () => {
    expect(validateDefinition(definition(), on.pack, { extension: on.extension }).ok).toBe(true);
    const refused = validateDefinition(definition(), omitted.pack, {
      extension: omitted.extension,
    });
    expect(refused.ok ? [] : refused.errors.map((e) => e.code)).toContain('invalid_node_type');
    expect(EXTENSION_STEP_FEATURES.call_workflow).toBe('call_workflow_step');
  });

  it('REQ-285: publish checks the target id, refuses a templated target and bounds the timeout', () => {
    expect(errorsOf({ ...callParams, workflow_id: 'has space' })).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.workflow_id',
    ]);
    expect(errorsOf({ ...callParams, workflow_id: '{{trigger.body.target}}' })).not.toEqual([]);
    for (const timeout_seconds of [0, MAX_DELAY_SECONDS + 1]) {
      expect(errorsOf({ ...callParams, timeout_seconds })).toContainEqual([
        'invalid_param_type',
        'nodes.0.params.timeout_seconds',
      ]);
    }
    expect(errorsOf({ ...callParams, on_failure: 'retry' })).toContainEqual([
      'invalid_enum_value',
      'nodes.0.params.on_failure',
    ]);
    expect(errorsOf({ workflow_id: 'wf_x', timeout_seconds: 60 })).toEqual([]);
  });

  it('REQ-285: parks on a child_run waitpoint naming the workflow and its resolved input, with no idempotency key', async () => {
    const step = planned();
    expect(step.isSideEffect).toBe(false);
    expect(step.idempotencyKey).toBeNull();
    expect(on.extension?.node('call_workflow').requiresApproval).toBe(false);
    const expected = {
      kind: 'wait_event',
      event: CHILD_RUN_EVENT,
      key: 'wf_onboard_laptop',
      timeoutMs: 3_600_000,
      child: {
        workflowId: 'wf_onboard_laptop',
        input: { employee: 'a@b.test', start: '2027-01-04' },
      },
    };
    expect(runCallWorkflow(step)).toEqual(expected);
    expect(
      await callWorkflowExecutor.execute(step, { attempt: 1, signal: AbortSignal.timeout(1000) }),
    ).toEqual(expected);
    const bare = runCallWorkflow(planned({ workflow_id: 'wf_x', timeout_seconds: 1 }));
    expect(bare).toMatchObject({ child: { workflowId: 'wf_x', input: {} } });
  });

  it('REQ-285: a bad value in an old snapshot fails the step permanently instead of parking', () => {
    const step = planned();
    for (const input of [
      { ...step.input, workflow_id: 'bad id' },
      { ...step.input, input: [1] },
      { ...step.input, timeout_seconds: 0 },
    ]) {
      expect(runCallWorkflow({ ...step, input })).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_request' },
      });
    }
  });

  it("REQ-285: a succeeded child's output becomes the step's output", () => {
    expect(
      resumeCallWorkflow(
        planned(),
        received({
          run_id: 'run_c',
          status: 'succeeded',
          output: { laptop: 'ordered' },
          error: null,
        }),
      ),
    ).toEqual({
      kind: 'succeeded',
      output: { run_id: 'run_c', status: 'succeeded', output: { laptop: 'ordered' }, error: null },
      next: 'after',
    });
  });

  it("REQ-285: a child's output past the router's cap arrives null and the step says it was cut", () => {
    const res = resumeCallWorkflow(
      planned(),
      received({
        run_id: 'run_c',
        status: 'succeeded',
        output: null,
        output_truncated: true,
        error: null,
      }),
    );
    expect(res).toMatchObject({
      kind: 'succeeded',
      output: { run_id: 'run_c', status: 'succeeded', output: null, output_truncated: true },
    });
  });

  it('REQ-285: a failed, cancelled or refused child fails the step unless on_failure is continue', () => {
    const failed = received({
      run_id: 'run_c',
      status: 'failed',
      output: { partial: true },
      error: { code: 'upstream_http', message: '500' },
    });
    expect(resumeCallWorkflow(planned(), failed)).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'child_run_failed',
        message: 'the wf_onboard_laptop run ended failed: upstream_http',
      },
    });
    const cancelled = received({ run_id: 'run_c', status: 'cancelled', output: null, error: null });
    expect(resumeCallWorkflow(planned(), cancelled)).toMatchObject({
      error: { code: 'child_run_failed', message: 'the wf_onboard_laptop run ended cancelled' },
    });
    const refused = received({
      run_id: null,
      status: 'refused',
      output: null,
      error: { code: 'workflow_unavailable', message: 'wf_onboard_laptop is not published' },
    });
    expect(resumeCallWorkflow(planned(), refused)).toMatchObject({
      error: { code: 'child_run_refused' },
    });
    // A failed child's output never reaches the parent: only a success is a result.
    expect(resumeCallWorkflow(planned({ ...callParams, on_failure: 'continue' }), failed)).toEqual({
      kind: 'succeeded',
      output: {
        run_id: 'run_c',
        status: 'failed',
        output: null,
        error: { code: 'upstream_http', message: '500' },
      },
      next: 'after',
    });
  });

  it('REQ-285: a timeout or an unreadable result fails the step, even with on_failure continue, and is never retried', () => {
    const lax = planned({ ...callParams, on_failure: 'continue' });
    const timedOut = resumeCallWorkflow(lax, {
      status: 'timed_out',
      event: CHILD_RUN_EVENT,
      key: 'wf_onboard_laptop',
    });
    expect(timedOut).toMatchObject({ kind: 'failed', error: { code: 'child_run_timed_out' } });
    for (const payload of [
      { status: 'odd' },
      { status: 'failed' },
      { run_id: 'run_c', status: 'failed', output: null, error: 'boom' },
      { run_id: 7, status: 'succeeded', output: {}, error: null },
      { run_id: 'run_c', status: 'failed', output: null, error: { code: 1, message: 'x' } },
      null,
    ]) {
      expect(resumeCallWorkflow(planned(), received(payload)), JSON.stringify(payload)).toEqual({
        kind: 'failed',
        class: 'permanent',
        error: {
          code: 'child_run_failed',
          message: 'the wf_onboard_laptop run sent no usable result',
        },
      });
    }
    if (timedOut.kind !== 'failed') throw new Error('expected failure');
    const policy = retryPolicy({ httpMaxRetries: 3, retryBaseMs: 1, retryCapMs: 1 });
    expect(decideRetry(timedOut, 1, policy).kind).toBe('give_up');
  });
});
