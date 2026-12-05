import { readFileSync } from 'node:fs';
import { loadCatalog, loadCatalogs, type WorkflowDefinition } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { planRecovery, type RecoveryStep } from '../../../src/services/recovery-plan.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const snapshot: WorkflowDefinition = {
  id: 'wf_a',
  name: 'Recovery',
  trigger: { type: 'manual' },
  entry: 'gate',
  limits: { max_steps: 8 },
  nodes: [
    {
      id: 'gate',
      type: 'approval',
      params: { message: '{{steps.lookup.output.order}}' },
      next: 'lookup',
    },
    { id: 'lookup', type: 'http_request', params: { method: 'GET' }, next: 'refund' },
    { id: 'refund', type: 'order_action', params: {}, next: null },
  ],
};
const gate: RecoveryStep = {
  stepSeq: 1,
  nodeId: 'gate',
  nodeType: 'approval',
  status: 'succeeded',
  idempotencyKey: null,
  approvalMessage: 'Approve {{literal}} for A',
};
const read: RecoveryStep = {
  stepSeq: 2,
  nodeId: 'lookup',
  nodeType: 'http_request',
  status: 'succeeded',
  idempotencyKey: null,
};
const boundary: RecoveryStep = {
  stepSeq: 3,
  nodeId: 'refund',
  nodeType: 'order_action',
  status: 'failed',
  idempotencyKey: null,
};

function plan(steps: RecoveryStep[] = [gate, read, boundary], ceiling = 8) {
  return planRecovery(
    {
      status: 'failed',
      snapshot,
      stepsExecuted: 3,
      currentNodeId: 'refund',
      workflowVersion: 1,
      secretPins: {},
      error: null,
    },
    steps,
    catalog,
    ceiling,
  );
}

describe('failed-run recovery planning', () => {
  it('REQ-460: a run that names a connection it never pinned is not recoverable; one that pinned it is', () => {
    const withConnection: WorkflowDefinition = {
      ...snapshot,
      nodes: snapshot.nodes.map((n) =>
        n.id === 'lookup'
          ? {
              ...n,
              params: {
                method: 'GET',
                url: 'https://api.example.test/orders',
                headers: { Authorization: { $connection: 'crm' } },
              },
            }
          : n,
      ),
    };
    const source = (connectionPins?: Record<string, number>) =>
      planRecovery(
        {
          status: 'failed',
          snapshot: withConnection,
          stepsExecuted: 3,
          currentNodeId: 'refund',
          workflowVersion: 1,
          secretPins: {},
          ...(connectionPins === undefined ? {} : { connectionPins }),
          error: null,
        },
        [gate, read, boundary],
        catalog,
        8,
      );
    expect(source()).toEqual({ outcome: 'ineligible', reason: 'missing_connection_pin' });
    expect(source({ crm: 2 })).toMatchObject({ outcome: 'eligible' });
  });

  it('REQ-581: re-asks the selected gate with its original recorded prompt', () => {
    expect(plan()).toMatchObject({
      outcome: 'eligible',
      carried_step_count: 2,
      gate: { node_id: 'gate', step_seq: 1, action: 'reask' },
      remaining_steps: 4,
      continuation: {
        gateStepSeq: 3,
        gateNodeId: 'gate',
        message: gate.approvalMessage,
        targetNodeId: 'refund',
      },
    });
  });

  it('REQ-581: counts both carried occurrences and the fresh gate toward the engine ceiling', () => {
    expect(plan(undefined, 3)).toEqual({ outcome: 'ineligible', reason: 'step_cap' });
    expect(plan(undefined, 4)).toMatchObject({ outcome: 'eligible', remaining_steps: 0 });
  });

  it('REQ-581: refuses an unrecorded, open or inconsistent failure boundary', () => {
    expect(plan([gate, read])).toMatchObject({ reason: 'invalid_boundary' });
    expect(plan([gate, read, { ...boundary, status: 'dispatching' }])).toMatchObject({
      reason: 'invalid_boundary',
    });
    expect(plan([gate, read, { ...boundary, stepSeq: 4 }])).toMatchObject({
      reason: 'invalid_boundary',
    });
  });

  it('REQ-581: restarting an ordinary failed approval takes just one new slot', () => {
    const failedGate: RecoveryStep = {
      ...gate,
      nodeId: 'second_gate',
      stepSeq: 2,
      status: 'failed',
    };
    const definition = {
      ...snapshot,
      nodes: [...snapshot.nodes, { id: 'second_gate', type: 'approval' }],
    };
    const run = {
      status: 'failed' as const,
      snapshot: definition,
      currentNodeId: 'second_gate',
      stepsExecuted: 2,
      workflowVersion: 1,
      secretPins: {},
      error: null,
    };
    expect(planRecovery(run, [gate, failedGate], catalog, 2)).toMatchObject({
      outcome: 'eligible',
      gate: { action: 'restart', step_seq: 2, node_id: 'second_gate' },
      continuation: null,
      remaining_steps: 0,
    });
    expect(
      planRecovery(
        {
          ...run,
          recoveryContinuation: {
            gateNodeId: 'second_gate',
            gateStepSeq: 2,
            targetNodeId: 'refund',
            message: 'Recorded',
          },
        },
        [gate, failedGate],
        catalog,
        2,
      ),
    ).toEqual({ outcome: 'ineligible', reason: 'step_cap' });
  });

  it('REQ-581: requires affirmative evidence for every possible keyed send', () => {
    const keyed = { ...boundary, idempotencyKey: 'run_a:3' };
    expect(plan([gate, read, keyed])).toMatchObject({ reason: 'unknown_dispatch_outcome' });
    expect(plan([gate, read, { ...keyed, dispatchState: 'unknown' }])).toMatchObject({
      reason: 'unknown_dispatch_outcome',
    });
    expect(plan([gate, read, { ...keyed, dispatchState: 'no_effect' }])).toMatchObject({
      outcome: 'eligible',
    });
  });

  it('REQ-581: a code step is a known step, before the boundary or as it, only with the extension loaded', () => {
    const packJson: unknown = JSON.parse(
      readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
    );
    const on = loadCatalogs(packJson, { extension: true });
    const code = { language: 'javascript', source: 'return {};', input: {}, output_schema: {} };
    const codeSnapshot: WorkflowDefinition = {
      ...snapshot,
      entry: 'shape',
      nodes: [
        { id: 'shape', type: 'code', params: code, next: 'lookup' },
        { id: 'lookup', type: 'http_request', params: { method: 'GET' }, next: 'total' },
        { id: 'total', type: 'code', params: code, next: null },
      ],
    };
    const shape: RecoveryStep = { ...read, stepSeq: 1, nodeId: 'shape', nodeType: 'code' };
    const lookup: RecoveryStep = { ...read, stepSeq: 2 };
    const total: RecoveryStep = {
      stepSeq: 3,
      nodeId: 'total',
      nodeType: 'code',
      status: 'failed',
      idempotencyKey: null,
    };
    const run = {
      status: 'failed' as const,
      snapshot: codeSnapshot,
      stepsExecuted: 3,
      currentNodeId: 'total',
      workflowVersion: 1,
      secretPins: {},
      error: { code: 'code_error', message: 'boom', node_id: 'total' },
    };
    // No side effect and no approval, so restarting a code step needs no gate.
    expect(planRecovery(run, [shape, lookup, total], on.pack, 8, on.extension)).toEqual({
      outcome: 'eligible',
      restart: { node_id: 'total', step_seq: 3 },
      carried_step_count: 2,
      gate: null,
      skipped_effects: [],
      remaining_steps: 5,
      continuation: null,
    });
    expect(planRecovery(run, [shape, lookup, total], on.pack, 8, null)).toEqual({
      outcome: 'ineligible',
      reason: 'invalid_boundary',
    });
    expect(planRecovery(run, [shape, lookup, total], catalog, 8)).toEqual({
      outcome: 'ineligible',
      reason: 'invalid_boundary',
    });
  });
});
