import { describe, expect, it } from 'vitest';
import { deriveRecoveryImpact, type ImpactStep } from '../../../src/services/recovery-impact.js';

const nodes = [
  { id: 'lookup', type: 'http_request', params: { method: 'GET', url: 'https://shop.example/o' } },
  {
    id: 'refund',
    type: 'http_request',
    params: { method: 'POST', url: 'https://api.stripe.com/v1/refunds' },
  },
  { id: 'gate', type: 'approval' },
  {
    id: 'crm',
    type: 'http_request',
    params: {
      method: 'POST',
      url: 'https://crm.example/notes',
      headers: { Authorization: { $connection: 'crm' } },
    },
  },
  { id: 'email', type: 'notify' },
  { id: 'route', type: 'condition' },
];

const step = (nodeId: string, stepSeq: number, over: Partial<ImpactStep> = {}): ImpactStep => ({
  nodeId,
  stepSeq,
  status: 'succeeded',
  idempotencyKey: null,
  ...over,
});
const keyed = (nodeId: string, stepSeq: number, over: Partial<ImpactStep> = {}) =>
  step(nodeId, stepSeq, { idempotencyKey: `run_a:${String(stepSeq)}`, ...over });

const stripe = { support: 'honoured', source: 'vendor', by: 'Stripe' } as const;

describe('recovery impact', () => {
  it('REQ-582: lists carried sends, the step that runs again and the gate asked again, each with its badge', () => {
    const steps = [
      step('lookup', 1),
      keyed('refund', 2),
      step('gate', 3),
      keyed('crm', 4, { status: 'failed' }),
    ];
    const impact = deriveRecoveryImpact(
      nodes,
      steps,
      { gate: { node_id: 'gate', step_seq: 3, action: 'reask' } },
      new Map([['crm', 'not_honoured']]),
    );
    expect(impact).toEqual({
      carried: [{ node_id: 'refund', step_seq: 2, badge: stripe }],
      runs_again: [
        {
          node_id: 'crm',
          step_seq: 4,
          badge: { support: 'not_honoured', source: 'connection', by: 'crm' },
        },
      ],
      gates_asked_again: [{ node_id: 'gate', step_seq: 3, action: 'reask' }],
      blocked: [],
    });
  });

  it('REQ-582: a step whose send may have landed is blocked even when its target honours the key', () => {
    const steps = [keyed('email', 1), keyed('refund', 2, { status: 'failed' })];
    expect(deriveRecoveryImpact(nodes, steps, 'blocked')).toEqual({
      carried: [
        {
          node_id: 'email',
          step_seq: 1,
          badge: { support: 'honoured', source: 'node_type', by: 'notify' },
        },
      ],
      runs_again: [],
      gates_asked_again: [],
      blocked: [
        { node_id: 'refund', step_seq: 2, badge: stripe, reason: 'unknown_dispatch_outcome' },
      ],
    });
  });

  it('REQ-582: a send carried from an earlier recovery stays listed as carried', () => {
    const steps = [
      step('refund', 1, { carriedSend: true }),
      step('route', 2, { status: 'failed' }),
    ];
    expect(deriveRecoveryImpact(nodes, steps, { gate: null })).toEqual({
      carried: [{ node_id: 'refund', step_seq: 1, badge: stripe }],
      runs_again: [{ node_id: 'route', step_seq: 2, badge: null }],
      gates_asked_again: [],
      blocked: [],
    });
  });

  it('REQ-582: an undeclared connection and a read that runs again show no overstated badge', () => {
    const undeclared = deriveRecoveryImpact(
      nodes,
      [keyed('crm', 1), step('lookup', 2, { status: 'failed' })],
      {
        gate: null,
      },
    );
    expect(undeclared.carried).toEqual([
      {
        node_id: 'crm',
        step_seq: 1,
        badge: { support: 'unknown', source: 'connection', by: 'crm' },
      },
    ]);
    expect(undeclared.runs_again).toEqual([{ node_id: 'lookup', step_seq: 2, badge: null }]);
    // A keyed step whose node left the snapshot still sent something: never "sent once".
    expect(
      deriveRecoveryImpact([], [keyed('gone', 1), step('gone2', 2, { status: 'failed' })], {
        gate: null,
      }).carried,
    ).toEqual([
      { node_id: 'gone', step_seq: 1, badge: { support: 'unknown', source: 'default', by: null } },
    ]);
  });
});

describe('REQ-481: impact of a checked-first restart', () => {
  it('REQ-481: the lookup, the check and the send run again, and the send is marked checked first', () => {
    const checkedNodes = [
      ...nodes,
      { id: 'refund_lookup', type: 'http_request', params: { method: 'GET', url: 'https://x' } },
      { id: 'refund_check', type: 'condition' },
    ];
    const steps = [
      keyed('email', 1),
      step('refund_lookup', 2),
      step('refund_check', 3),
      keyed('refund', 4, { status: 'failed' }),
    ];
    expect(
      deriveRecoveryImpact(checkedNodes, steps, {
        gate: null,
        restart: { node_id: 'refund_lookup', step_seq: 2 },
      }),
    ).toEqual({
      carried: [
        {
          node_id: 'email',
          step_seq: 1,
          badge: { support: 'honoured', source: 'node_type', by: 'notify' },
        },
      ],
      runs_again: [
        { node_id: 'refund_lookup', step_seq: 2, badge: null },
        { node_id: 'refund_check', step_seq: 3, badge: null },
        { node_id: 'refund', step_seq: 4, badge: stripe, checked_first: true },
      ],
      gates_asked_again: [],
      blocked: [],
    });
  });
});
