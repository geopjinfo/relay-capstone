import {
  ProductionRunResponse,
  ProductionStep,
  RunOverview,
  RunResponse,
  Step,
} from '@relay/contract';
import type { RunState } from '@relay/db';
import { describe, expect, it } from 'vitest';
import { toRun, toRunOverview, toStep } from '../../../src/controllers/run-mappers.js';
import type { RunTrace, StepView } from '../../../src/services/run-service.js';

const now = new Date('2026-12-11T10:00:00.000Z');

const run: RunState = {
  id: 'run_child',
  workflowId: 'wf_trace',
  status: 'succeeded',
  snapshot: {
    id: 'wf_trace',
    name: 'Trace',
    trigger: { type: 'webhook' },
    entry: 'n1',
    limits: { max_steps: 5 },
    nodes: [{ id: 'n1', type: 'notify', params: {}, next: null }],
  },
  triggerType: 'manual',
  input: {},
  currentNodeId: null,
  stepsExecuted: 1,
  aiTokensUsed: 0,
  error: null,
  cancelRequestedAt: null,
  reclaimCount: 0,
  traceId: null,
  traceParent: null,
  createdAt: now,
  startedAt: now,
  finishedAt: now,
  workspaceId: 'ws_default',
  secretPins: {},
  recoveryOf: 'run_source',
};

const step: StepView = {
  id: 1,
  runId: 'run_child',
  stepSeq: 1,
  nodeId: 'n1',
  nodeType: 'notify',
  status: 'succeeded',
  attempt: 1,
  nextAttemptAt: null,
  resolvedInput: {},
  output: {},
  error: null,
  attempts: null,
  tokensPrompt: null,
  tokensCompletion: null,
  idempotencyKey: null,
  resumeAt: null,
  startedAt: now,
  finishedAt: now,
  durationMs: 0,
  carriedFrom: { runId: 'run_source', stepSeq: 1 },
};

const trace: RunTrace = { run, steps: [step], approvalBySeq: new Map() };
// The run that was recovered: it points at its child instead.
const sourceTrace: RunTrace = {
  run: { ...run, id: 'run_source', status: 'failed', recoveryOf: null },
  steps: [],
  approvalBySeq: new Map(),
  recoveryChildId: 'run_child',
};

describe('run mappers', () => {
  it('REQ-581: omits recovery fields from graded trace responses', () => {
    const body = toRun(trace, { production: false });
    expect(body).not.toHaveProperty('recovery_of');
    expect(body.steps[0]).not.toHaveProperty('carried_from');
    expect(() => RunResponse.parse(body)).not.toThrow();

    const singleStep = toStep(step, null, { production: false });
    expect(singleStep).not.toHaveProperty('carried_from');
    expect(() => Step.parse(singleStep)).not.toThrow();
  });

  it('REQ-581: includes recovery fields in production trace responses', () => {
    const body = toRun(trace, { production: true });
    expect(body).toHaveProperty('recovery_of', 'run_source');
    expect(body.steps[0]).toHaveProperty('carried_from', { run_id: 'run_source', step_seq: 1 });
    expect(() => ProductionRunResponse.parse(body)).not.toThrow();

    const singleStep = toStep(step, null, { production: true });
    expect(singleStep).toHaveProperty('carried_from', { run_id: 'run_source', step_seq: 1 });
    expect(() => ProductionStep.parse(singleStep)).not.toThrow();
  });

  it('REQ-581: omits recovery fields from graded step summaries (?steps=summary)', () => {
    const body = toRunOverview(trace, { production: false });
    expect(body).not.toHaveProperty('recovery_of');
    expect(body.steps[0]).not.toHaveProperty('carried_from');
    expect(() => RunOverview.parse(body)).not.toThrow();
  });

  it('REQ-581: omits recovery_child_id from a graded source run, full and summary', () => {
    const full = toRun(sourceTrace, { production: false });
    expect(full).not.toHaveProperty('recovery_child_id');
    expect(() => RunResponse.parse(full)).not.toThrow();

    const summary = toRunOverview(sourceTrace, { production: false });
    expect(summary).not.toHaveProperty('recovery_child_id');
    expect(() => RunOverview.parse(summary)).not.toThrow();
  });

  it('REQ-581: keeps recovery_child_id on a production source run, full and summary', () => {
    for (const body of [
      toRun(sourceTrace, { production: true }),
      toRunOverview(sourceTrace, { production: true }),
    ]) {
      expect(body).toHaveProperty('recovery_child_id', 'run_child');
      expect(() => ProductionRunResponse.parse(body)).not.toThrow();
    }
    const summary = toRunOverview(trace, { production: true });
    expect(summary).toHaveProperty('recovery_of', 'run_source');
    expect(summary.steps[0]).toHaveProperty('carried_from', { run_id: 'run_source', step_seq: 1 });
  });
});
