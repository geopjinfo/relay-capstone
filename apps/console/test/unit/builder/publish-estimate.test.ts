import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import {
  callPriceFromSpend,
  estimatePublish,
  formatSpan,
} from '../../../src/builder/publish-estimate.js';
import { SEEDS } from '../../support/fixtures.js';

const seed = (id: string): WorkflowDefinition => {
  const found = SEEDS.find((s) => s.id === id);
  if (!found) throw new Error(`no seed ${id}`);
  return found;
};

const flow = (
  nodes: WorkflowDefinition['nodes'],
  limits: WorkflowDefinition['limits'] = { max_steps: 10 },
): WorkflowDefinition => ({
  id: 'wf_t',
  name: 'T',
  trigger: { type: 'manual' },
  entry: nodes[0]?.id ?? '',
  limits,
  nodes,
});

describe('publish estimate (REQ-373)', () => {
  it('REQ-373: a branching flow counts its longest path, and each count takes its own worst path', () => {
    const e = estimatePublish(
      flow([
        { id: 'pick', type: 'condition', params: {}, on_true: 'ask', on_false: 'wait' },
        { id: 'ask', type: 'ai', params: {}, next: 'gate' },
        { id: 'gate', type: 'approval', params: {}, next: null },
        { id: 'wait', type: 'delay', params: { seconds: 3600 }, next: 'pause' },
        { id: 'pause', type: 'delay', params: { seconds: 300 }, next: 'tell' },
        { id: 'tell', type: 'notify', params: {}, next: null },
      ]),
    );
    expect(e).toEqual({
      steps: 4,
      loops: false,
      overCap: false,
      cap: 10,
      aiSteps: 1,
      aiCalls: 2,
      approvals: 1,
      delaySeconds: 3900,
      delayUnknown: false,
      aiCostMicros: 0n,
      aiCostUnpriced: false,
    });
  });

  it('REQ-373: a reachable loop bounds steps by the cap and leaves AI calls open', () => {
    const e = estimatePublish(seed('wf_runaway'));
    expect(e.loops).toBe(true);
    expect(e.steps).toBe(seed('wf_runaway').limits.max_steps);
    const withAi = estimatePublish(
      flow([
        { id: 'think', type: 'ai', params: {}, next: 'again' },
        { id: 'again', type: 'condition', params: {}, on_true: 'think', on_false: null },
      ]),
    );
    expect(withAi.loops).toBe(true);
    expect(withAi.aiCalls).toBeNull();
    expect(withAi.aiSteps).toBe(1);
  });

  it('REQ-373: a path longer than the cap says the run fails at it', () => {
    const e = estimatePublish(
      flow(
        [
          { id: 'a', type: 'notify', params: {}, next: 'b' },
          { id: 'b', type: 'notify', params: {}, next: 'c' },
          { id: 'c', type: 'notify', params: {}, next: null },
        ],
        { max_steps: 2 },
      ),
    );
    expect(e).toMatchObject({ steps: 2, loops: false, overCap: true });
  });

  it('REQ-373: a delay with a missing or negative length adds nothing and is not read as templated', () => {
    const e = estimatePublish(
      flow([
        { id: 'none', type: 'delay', params: {}, next: 'back' },
        { id: 'back', type: 'delay', params: { seconds: -5 }, next: null },
      ]),
    );
    expect(e).toMatchObject({ steps: 2, delaySeconds: 0, delayUnknown: false });
  });

  it('REQ-373: a templated delay is unknown, a missing target ends the path, and an empty draft is zero', () => {
    const e = estimatePublish(
      flow([
        { id: 'wait', type: 'delay', params: { seconds: '{{trigger.body.s}}' }, next: 'ghost' },
      ]),
    );
    expect(e).toMatchObject({ steps: 1, delaySeconds: 0, delayUnknown: true });
    expect(estimatePublish(flow([]))).toMatchObject({ steps: 0, aiSteps: 0, approvals: 0 });
  });

  it('REQ-373: a missing target mid-path ends that branch, and the other branch still counts', () => {
    const mid = estimatePublish(
      flow([
        { id: 'pick', type: 'condition', params: {}, on_true: 'ask', on_false: 'wait' },
        { id: 'ask', type: 'ai', params: {}, next: 'ghost' },
        { id: 'wait', type: 'delay', params: { seconds: 60 }, next: 'gate' },
        { id: 'gate', type: 'approval', params: {}, next: null },
      ]),
    );
    // pick -> ask stops at the missing target; pick -> wait -> gate is the longest path.
    expect(mid).toMatchObject({ steps: 3, approvals: 1, aiSteps: 1, delaySeconds: 60 });
  });

  it('REQ-373: a shared step counts once per path, a self-loop is a loop, and a missing entry is zero', () => {
    const diamond = estimatePublish(
      flow([
        { id: 'pick', type: 'condition', params: {}, on_true: 'ask', on_false: 'gate' },
        { id: 'ask', type: 'ai', params: {}, next: 'join' },
        { id: 'gate', type: 'approval', params: {}, next: 'join' },
        { id: 'join', type: 'delay', params: { seconds: 30 }, next: null },
      ]),
    );
    expect(diamond).toMatchObject({ steps: 3, aiSteps: 1, approvals: 1, delaySeconds: 30 });
    const self = estimatePublish(
      flow([{ id: 'again', type: 'ai', params: {}, next: 'again' }], { max_steps: 7 }),
    );
    expect(self).toMatchObject({ steps: 7, loops: true, aiSteps: 1, aiCalls: null });
    const missing = estimatePublish({
      ...flow([{ id: 'a', type: 'ai', params: {}, next: null }]),
      entry: 'ghost',
    });
    expect(missing).toMatchObject({ steps: 0, aiSteps: 0, loops: false });
  });

  it('REQ-373: a loop down one branch makes steps the cap, while the longer branch sets the counts', () => {
    const e = estimatePublish(
      flow(
        [
          { id: 'pick', type: 'condition', params: {}, on_true: 'retry', on_false: 'a' },
          { id: 'retry', type: 'delay', params: { seconds: 5 }, next: 'pick' },
          { id: 'a', type: 'approval', params: {}, next: 'b' },
          { id: 'b', type: 'ai', params: {}, next: 'c' },
          { id: 'c', type: 'approval', params: {}, next: null },
        ],
        { max_steps: 20 },
      ),
    );
    expect(e).toMatchObject({ steps: 20, loops: true, approvals: 2, aiSteps: 1, aiCalls: null });
  });

  it('REQ-373: a very long chain is walked without overflowing the stack', () => {
    const n = 50_000;
    const nodes: WorkflowDefinition['nodes'] = Array.from({ length: n }, (_, i) => ({
      id: `s${String(i)}`,
      type: 'approval',
      params: {},
      next: i + 1 < n ? `s${String(i + 1)}` : null,
    }));
    const e = estimatePublish(flow(nodes, { max_steps: 1000 }));
    expect(e).toMatchObject({ steps: 1000, overCap: true, loops: false });
  });

  it('REQ-373: the seeds estimate as their paths read', () => {
    expect(estimatePublish(seed('wf_expense_approval'))).toMatchObject({
      steps: 3,
      loops: false,
      approvals: 1,
      aiSteps: 0,
    });
  });

  it('REQ-373: spans read in their two largest units', () => {
    expect(formatSpan(0)).toBe('0 s');
    expect(formatSpan(45)).toBe('45 s');
    expect(formatSpan(3900)).toBe('1 h 5 min');
    expect(formatSpan(93_784)).toBe('1 d 2 h');
    expect(formatSpan(2_592_000)).toBe('30 d');
    expect(formatSpan(0.2)).toBe('under 1 s');
    expect(formatSpan(0.49)).toBe('under 1 s');
    expect(formatSpan(0.5)).toBe('1 s');
    expect(formatSpan(Number.POSITIVE_INFINITY)).toBe('no limit');
    expect(formatSpan(Number.NaN)).toBe('no limit');
  });

  it("REQ-373: the server's step ceiling caps the estimate when it is below the workflow's own cap", () => {
    const chain = flow(
      [
        { id: 'a', type: 'notify', params: {}, next: 'b' },
        { id: 'b', type: 'notify', params: {}, next: 'c' },
        { id: 'c', type: 'notify', params: {}, next: null },
      ],
      { max_steps: 10 },
    );
    expect(estimatePublish(chain, undefined, 2)).toMatchObject({ steps: 2, overCap: true, cap: 2 });
    expect(estimatePublish(chain, undefined, 50)).toMatchObject({
      steps: 3,
      overCap: false,
      cap: 10,
    });
    expect(estimatePublish(chain)).toMatchObject({ steps: 3, cap: 10 });
    const loop = flow([{ id: 'again', type: 'ai', params: {}, next: 'again' }], { max_steps: 70 });
    expect(estimatePublish(loop, undefined, 40)).toMatchObject({ steps: 40, loops: true, cap: 40 });
  });
});

describe('publish cost estimate (REQ-373 part two)', () => {
  const totals = (calls: number, cost: string, unpriced = 0) => ({
    calls,
    prompt_tokens: 0,
    completion_tokens: 0,
    cost_micros: cost,
    unpriced_calls: unpriced,
    cache_hits: 0,
  });
  const spend = (
    total: ReturnType<typeof totals>,
    nodes: { node_id: string; t: ReturnType<typeof totals> }[],
  ) => ({
    total,
    nodes: nodes.map((n) => ({ workflow_id: 'wf_t', node_id: n.node_id, ...n.t })),
  });

  it("REQ-373: the dearest AI path costs two calls a step at each step's booked average", () => {
    const price = callPriceFromSpend(
      spend(totals(6, '600'), [
        { node_id: 'ask', t: totals(2, '300') },
        { node_id: 'judge', t: totals(4, '300') },
      ]),
      'wf_t',
    );
    const e = estimatePublish(
      flow([
        { id: 'pick', type: 'condition', params: {}, on_true: 'ask', on_false: 'judge' },
        { id: 'ask', type: 'ai', params: {}, next: null },
        { id: 'judge', type: 'ai', params: {}, next: null },
      ]),
      price ?? undefined,
    );
    // ask averages 150 a call, judge 75: the dearest path is ask's, two calls.
    expect(e.aiCostMicros).toBe(300n);
    expect(e.aiCostUnpriced).toBe(false);
  });

  it("REQ-373: a step with no booked calls takes the workflow's average, rounded up", () => {
    const price = callPriceFromSpend(
      spend(totals(3, '100'), [{ node_id: 'old', t: totals(3, '100') }]),
      'wf_t',
    );
    const e = estimatePublish(
      flow([{ id: 'fresh', type: 'ai', params: {}, next: null }]),
      price ?? undefined,
    );
    expect(e.aiCostMicros).toBe(68n);
  });

  it('REQ-373: unpriced calls are left out of an average, so only unpriced calls give no price', () => {
    expect(
      callPriceFromSpend(
        spend(totals(4, '0', 4), [{ node_id: 'ask', t: totals(4, '0', 4) }]),
        'wf_t',
      ),
    ).toBeNull();
    const price = callPriceFromSpend(
      spend(totals(5, '100', 4), [{ node_id: 'ask', t: totals(5, '100', 4) }]),
      'wf_t',
    );
    const e = estimatePublish(
      flow([{ id: 'ask', type: 'ai', params: {}, next: null }]),
      price ?? undefined,
    );
    expect(e.aiCostMicros).toBe(200n);
  });

  it("REQ-373: a step its pricer can't price adds nothing and is flagged", () => {
    const e = estimatePublish(
      flow([
        { id: 'a', type: 'ai', params: {}, next: 'b' },
        { id: 'b', type: 'ai', params: {}, next: null },
      ]),
      (node) => (node.id === 'a' ? 10n : null),
    );
    expect(e).toMatchObject({ aiCostMicros: 20n, aiCostUnpriced: true });
  });

  it('REQ-373: with nothing booked there is no price at all', () => {
    expect(callPriceFromSpend(spend(totals(0, '0'), []), 'wf_t')).toBeNull();
  });

  it('REQ-373: around a loop the cost is per pass', () => {
    const price = callPriceFromSpend(spend(totals(1, '50'), []), 'wf_t');
    const e = estimatePublish(
      flow([
        { id: 'ask', type: 'ai', params: {}, next: 'again' },
        { id: 'again', type: 'condition', params: {}, on_true: 'ask', on_false: null },
      ]),
      price ?? undefined,
    );
    expect(e).toMatchObject({ loops: true, aiCalls: null, aiCostMicros: 100n });
  });

  it("REQ-373: another workflow's rows never price this one's steps", () => {
    const price = callPriceFromSpend(
      {
        total: totals(1, '900'),
        nodes: [{ workflow_id: 'wf_other', node_id: 'ask', ...totals(1, '900') }],
      },
      'wf_t',
    );
    const e = estimatePublish(
      flow([{ id: 'ask', type: 'ai', params: {}, next: null }]),
      price ?? undefined,
    );
    // Falls back to the total, which the api already scoped to this workflow.
    expect(e.aiCostMicros).toBe(1800n);
  });
});
