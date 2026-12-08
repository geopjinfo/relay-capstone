import { readFileSync } from 'node:fs';
import { isCheckedFirst } from '@relay/contract';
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

describe('REQ-481: recovery of a checked-first send', () => {
  // gate -> refund_lookup -> refund_check -> refund, the shape `addCheckFirst` builds.
  const checked: WorkflowDefinition = {
    ...snapshot,
    nodes: [
      { id: 'gate', type: 'approval', params: { message: 'Refund?' }, next: 'refund_lookup' },
      {
        id: 'refund_lookup',
        type: 'http_request',
        params: { method: 'GET', url: 'https://shop.example/orders/1' },
        next: 'refund_check',
      },
      {
        id: 'refund_check',
        type: 'condition',
        params: {
          left: '{{nodes.refund_lookup.output.body.status}}',
          op: 'not_equals',
          right: 'refunded',
        },
        on_true: 'refund',
        on_false: null,
      },
      { id: 'refund', type: 'order_action', params: {}, next: null },
    ],
  };
  it('REQ-481: the fixture is the shape the contract helper recognises', () => {
    expect(isCheckedFirst(checked, 'refund')).toBe(true);
  });
  const lookup: RecoveryStep = {
    stepSeq: 2,
    nodeId: 'refund_lookup',
    nodeType: 'http_request',
    status: 'succeeded',
    idempotencyKey: null,
  };
  const check: RecoveryStep = {
    stepSeq: 3,
    nodeId: 'refund_check',
    nodeType: 'condition',
    status: 'succeeded',
    idempotencyKey: null,
  };
  const send: RecoveryStep = {
    stepSeq: 4,
    nodeId: 'refund',
    nodeType: 'order_action',
    status: 'failed',
    idempotencyKey: 'run_a:4',
    dispatchState: 'unknown',
  };
  const planChecked = (
    steps: RecoveryStep[] = [gate, lookup, check, send],
    definition: WorkflowDefinition = checked,
    ceiling = 8,
  ) =>
    planRecovery(
      {
        status: 'failed',
        snapshot: definition,
        stepsExecuted: steps.length,
        currentNodeId: 'refund',
        workflowVersion: 1,
        secretPins: {},
        error: null,
      },
      steps,
      catalog,
      ceiling,
    );

  it('REQ-481: a send that may have landed restarts at the lookup that checks it', () => {
    expect(planChecked()).toEqual({
      outcome: 'eligible',
      restart: { node_id: 'refund_lookup', step_seq: 2 },
      carried_step_count: 1,
      gate: { node_id: 'gate', step_seq: 1, action: 'reask' },
      skipped_effects: [],
      // 8 - 1 carried - the re-asked gate - lookup, check and the send.
      remaining_steps: 3,
      continuation: {
        gateStepSeq: 2,
        gateNodeId: 'gate',
        message: gate.approvalMessage,
        targetNodeId: 'refund_lookup',
      },
    });
    // A dispatch still pending at the failure counts the same as unknown.
    expect(planChecked([gate, lookup, check, { ...send, dispatchState: 'pending' }])).toMatchObject(
      { restart: { node_id: 'refund_lookup', step_seq: 2 } },
    );
  });

  it('REQ-481: a send proved not to have landed still restarts at itself', () => {
    expect(
      planChecked([gate, lookup, check, { ...send, dispatchState: 'no_effect' }]),
    ).toMatchObject({ restart: { node_id: 'refund', step_seq: 4 }, carried_step_count: 3 });
  });

  it('REQ-481: stays refused when the send is not checked first or the run did not just pass the check', () => {
    // The plain graph from part one: no lookup and condition in front of the send.
    expect(
      plan([gate, read, { ...boundary, idempotencyKey: 'run_a:3', dispatchState: 'unknown' }]),
    ).toMatchObject({ reason: 'unknown_dispatch_outcome' });
    // Another way into the send makes the pattern incomplete.
    const bypass = {
      ...checked,
      nodes: checked.nodes.map((n) => (n.id === 'gate' ? { ...n, next: 'refund' } : n)),
    };
    expect(planChecked([gate, { ...send, stepSeq: 2 }], bypass)).toMatchObject({
      reason: 'unknown_dispatch_outcome',
    });
    // The two steps before the send must be the lookup and its check, in that order.
    const swapped = [gate, { ...check, stepSeq: 2 }, { ...lookup, stepSeq: 3 }, send];
    expect(planChecked(swapped)).toMatchObject({ reason: 'unknown_dispatch_outcome' });
    expect(
      planChecked([
        { ...gate, stepSeq: 1 },
        { ...check, stepSeq: 2 },
        { ...send, stepSeq: 3 },
      ]),
    ).toMatchObject({ reason: 'unknown_dispatch_outcome' });
  });

  it('REQ-481: a run that passed the lookup and check still stays refused when another edge skips them', () => {
    const sideDoor: WorkflowDefinition = {
      ...checked,
      nodes: [
        ...checked.nodes,
        { id: 'side', type: 'notify', params: { channel: 'chat', message: 'x' }, next: 'refund' },
      ],
    };
    expect(planChecked(undefined, sideDoor)).toMatchObject({ reason: 'unknown_dispatch_outcome' });
    const bothBranches: WorkflowDefinition = {
      ...checked,
      nodes: checked.nodes.map((n) => (n.id === 'refund_check' ? { ...n, on_false: 'refund' } : n)),
    };
    expect(planChecked(undefined, bothBranches)).toMatchObject({
      reason: 'unknown_dispatch_outcome',
    });
  });

  it('REQ-481: in a loop, only the occurrence that just failed restarts; earlier ones stay carried', () => {
    const loop: WorkflowDefinition = {
      ...snapshot,
      entry: 'post_lookup',
      nodes: [
        {
          id: 'post_lookup',
          type: 'http_request',
          params: { method: 'GET', url: 'https://crm.example/notes' },
          next: 'post_check',
        },
        {
          id: 'post_check',
          type: 'condition',
          params: { left: '{{nodes.post_lookup.output.body.count}}', op: 'less_than', right: '2' },
          on_true: 'post',
          on_false: null,
        },
        {
          id: 'post',
          type: 'http_request',
          params: { method: 'POST', url: 'https://crm.example/notes' },
          next: 'post_lookup',
        },
      ],
    };
    const at = (stepSeq: number, nodeId: string, nodeType: string): RecoveryStep => ({
      stepSeq,
      nodeId,
      nodeType,
      status: 'succeeded',
      idempotencyKey: null,
    });
    const steps: RecoveryStep[] = [
      at(1, 'post_lookup', 'http_request'),
      at(2, 'post_check', 'condition'),
      { ...at(3, 'post', 'http_request'), idempotencyKey: 'run_a:3' },
      at(4, 'post_lookup', 'http_request'),
      at(5, 'post_check', 'condition'),
      {
        ...at(6, 'post', 'http_request'),
        status: 'failed',
        idempotencyKey: 'run_a:6',
        dispatchState: 'unknown',
      },
    ];
    expect(
      planRecovery(
        {
          status: 'failed',
          snapshot: loop,
          stepsExecuted: 6,
          currentNodeId: 'post',
          workflowVersion: 1,
          secretPins: {},
          error: null,
        },
        steps,
        catalog,
        8,
      ),
    ).toEqual({
      outcome: 'eligible',
      restart: { node_id: 'post_lookup', step_seq: 4 },
      carried_step_count: 3,
      gate: null,
      skipped_effects: [],
      remaining_steps: 2,
      continuation: null,
    });
  });

  it('REQ-481: refuses when the cap leaves no room for the lookup, the check and the send', () => {
    expect(planChecked(undefined, checked, 4)).toEqual({
      outcome: 'ineligible',
      reason: 'step_cap',
    });
    expect(planChecked(undefined, checked, 5)).toMatchObject({ remaining_steps: 0 });
  });

  it('REQ-481: a sensitive send with no gate to re-ask stays refused', () => {
    const noGate = {
      ...checked,
      entry: 'refund_lookup',
      nodes: checked.nodes.filter((n) => n.id !== 'gate'),
    };
    const steps = [
      { ...lookup, stepSeq: 1 },
      { ...check, stepSeq: 2 },
      { ...send, stepSeq: 3 },
    ];
    expect(planChecked(steps, noGate)).toEqual({
      outcome: 'ineligible',
      reason: 'fresh_approval_required',
    });
  });
});
