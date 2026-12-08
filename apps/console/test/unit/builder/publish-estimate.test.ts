import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { estimatePublish, formatSpan } from '../../../src/builder/publish-estimate.js';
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
      aiSteps: 1,
      aiCalls: 2,
      approvals: 1,
      delaySeconds: 3900,
      delayUnknown: false,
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
    expect(formatSpan(Number.POSITIVE_INFINITY)).toBe('too long to show');
  });
});
