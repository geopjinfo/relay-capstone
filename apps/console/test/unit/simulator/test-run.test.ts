import type { SimulationEvent, WorkflowDefinition } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  sameTestStates,
  testRunOf,
  testStatesOf,
  TEST_STATE_LABELS,
} from '../../../src/simulator/test-run.js';

const DEF: WorkflowDefinition = {
  id: 'wf_t',
  name: 'T',
  trigger: { type: 'manual' },
  entry: 'classify',
  limits: { max_steps: 20, timeout_seconds: 60, max_ai_tokens: 1000 },
  nodes: [
    { id: 'classify', type: 'ai', params: { prompt: 'p', output_schema: {} }, next: 'route' },
    {
      id: 'route',
      type: 'condition',
      params: { left: '{{trigger.body.x}}', op: 'equals', right: 'y' },
      on_true: 'gate',
      on_false: 'tell',
    },
    { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'tell' },
    { id: 'tell', type: 'notify', params: { channel: 'c', message: 'm' }, next: null },
  ],
};

type StepEvent = Extract<SimulationEvent, { type: 'step' }>;

function step(
  seq: number,
  node_id: string,
  status: StepEvent['status'],
  at_ms: number,
  over: Partial<StepEvent> = {},
): StepEvent {
  return {
    type: 'step',
    seq,
    node_id,
    node_type: DEF.nodes.find((n) => n.id === node_id)?.type ?? 'notify',
    attempt: 1,
    status,
    input: {},
    sent: [],
    at_ms,
    ...over,
  };
}

const end = (
  status: Extract<SimulationEvent, { type: 'end' }>['status'],
  at_ms: number,
): SimulationEvent => ({ type: 'end', status, steps_executed: 3, at_ms });

describe('test run overlay', () => {
  it('REQ-517: labels every state the card pill can show', () => {
    expect(TEST_STATE_LABELS).toEqual({
      queued: 'Queued',
      running: 'Running',
      waiting: 'Waiting',
      done: 'Done',
      failed: 'Failed',
      rejected: 'Rejected',
      skipped: 'Skipped',
    });
  });

  it('REQ-517: steps the playback has not reached are queued, and skipped once the end shows', () => {
    const events: SimulationEvent[] = [
      step(1, 'classify', 'succeeded', 0),
      step(2, 'route', 'succeeded', 0, { output: { result: false } }),
      step(3, 'tell', 'succeeded', 0, { sent: [{ to: 'c' }] }),
      end('succeeded', 0),
    ];
    const midway = testRunOf(DEF, events, 1);
    expect(midway.ended).toBe(false);
    expect(midway.steps.get('classify')?.state).toBe('done');
    expect(midway.steps.get('route')?.state).toBe('queued');
    expect(midway.steps.get('gate')?.state).toBe('queued');

    const whole = testRunOf(DEF, events);
    expect(whole.ended).toBe(true);
    expect(whole.steps.get('gate')).toMatchObject({ state: 'skipped', ms: null, visits: 0 });
    expect(whole.steps.get('tell')).toMatchObject({ state: 'done', sends: 1 });
  });

  it('REQ-517: a retry is running, a give-up fails, and the duration is the simulated wait', () => {
    const events: SimulationEvent[] = [
      step(1, 'classify', 'retry', 0, { error: { code: 'x', message: 'down' } }),
      step(1, 'classify', 'retry', 2000, { attempt: 2, error: { code: 'x', message: 'down' } }),
      step(1, 'classify', 'failed', 6000, { attempt: 3, error: { code: 'x', message: 'down' } }),
      end('failed', 6000),
    ];
    expect(testRunOf(DEF, events, 2).steps.get('classify')).toMatchObject({
      state: 'running',
      ms: 2000,
      attempts: 2,
    });
    const run = testRunOf(DEF, events);
    expect(run.steps.get('classify')).toMatchObject({ state: 'failed', ms: 6000, attempts: 3 });
    expect(run.steps.get('classify')?.lines).toEqual([
      'classify would fail and try again (attempt 1).',
      'classify would fail and try again (attempt 2).',
      'classify would fail: down.',
    ]);
  });

  it('REQ-517: a gate waits while approved and reads rejected when rejected', () => {
    const approve: SimulationEvent[] = [
      step(1, 'classify', 'succeeded', 0),
      step(2, 'route', 'succeeded', 0),
      { type: 'approval', node_id: 'gate', message: 'ok?', decision: 'approve', at_ms: 0 },
      step(3, 'gate', 'succeeded', 0),
    ];
    expect(testRunOf(DEF, approve, 3).steps.get('gate')?.state).toBe('waiting');
    expect(testRunOf(DEF, approve).steps.get('gate')).toMatchObject({ state: 'done', visits: 1 });

    const reject: SimulationEvent[] = [
      ...approve.slice(0, 2),
      { type: 'approval', node_id: 'gate', message: 'ok?', decision: 'reject', at_ms: 0 },
      end('cancelled', 0),
    ];
    const run = testRunOf(DEF, reject);
    expect(run.steps.get('gate')).toMatchObject({ state: 'rejected', visits: 1 });
    expect(run.steps.get('tell')?.state).toBe('skipped');
  });

  it('REQ-517: a delay waits, and a step reached twice counts both visits and shows the latest', () => {
    const events: SimulationEvent[] = [
      step(1, 'classify', 'waiting', 0),
      step(1, 'classify', 'succeeded', 5000),
      step(2, 'route', 'succeeded', 5000),
      step(3, 'classify', 'succeeded', 5000, { pinned: true }),
    ];
    expect(testRunOf(DEF, events, 1).steps.get('classify')).toMatchObject({
      state: 'waiting',
      ms: 0,
    });
    expect(testRunOf(DEF, events).steps.get('classify')).toMatchObject({
      state: 'done',
      visits: 2,
      ms: 0,
      pinned: true,
      lines: ['classify would use its pinned output.'],
    });
  });

  it('REQ-416: a routed AI step keeps the route a real run would call, and an unrouted one none', () => {
    const events: SimulationEvent[] = [
      step(1, 'classify', 'succeeded', 0, { route: 'fast' }),
      step(2, 'route', 'succeeded', 0),
    ];
    const run = testRunOf(DEF, events);
    expect(run.steps.get('classify')?.route).toBe('fast');
    expect(run.steps.get('route')?.route).toBeNull();
    expect(run.steps.get('tell')?.route).toBeNull();
  });

  it('REQ-517: no line claims a send happened', () => {
    const events: SimulationEvent[] = [
      step(1, 'classify', 'succeeded', 0),
      step(2, 'route', 'succeeded', 0),
      step(3, 'tell', 'succeeded', 0, { sent: [{}] }),
      end('succeeded', 0),
    ];
    const lines = [...testRunOf(DEF, events).steps.values()].flatMap((s) => s.lines);
    expect(lines.every((l) => / would /.test(l))).toBe(true);
    expect(lines.join(' ')).not.toMatch(/\bsent\b|\bsucceeded\b|delivered/i);
  });

  it('REQ-517: requests are counted over every attempt of the visit', () => {
    const events: SimulationEvent[] = [
      step(1, 'tell', 'retry', 0, { sent: [{}] }),
      step(1, 'tell', 'succeeded', 1000, { attempt: 2, sent: [{}] }),
      end('succeeded', 1000),
    ];
    expect(testRunOf(DEF, events).steps.get('tell')).toMatchObject({ sends: 2, attempts: 2 });
  });

  it('REQ-517: the end says why steps were skipped', () => {
    const stopped: SimulationEvent[] = [
      step(1, 'classify', 'succeeded', 0),
      { type: 'end', status: 'stopped', node_id: 'classify', steps_executed: 1, at_ms: 0 },
    ];
    expect(testRunOf(DEF, stopped).end).toMatchObject({ status: 'stopped', node: 'classify' });
    expect(testRunOf(DEF, stopped, 1).end).toBeNull();
  });

  it('REQ-517: a stop names only the steps it leads to as cut off, not an untaken branch', () => {
    const stopped: SimulationEvent[] = [
      step(1, 'classify', 'succeeded', 0),
      step(2, 'route', 'succeeded', 0, { output: { result: true } }),
      { type: 'approval', node_id: 'gate', message: 'ok?', decision: 'approve', at_ms: 0 },
      step(3, 'gate', 'succeeded', 0),
      { type: 'end', status: 'stopped', node_id: 'gate', steps_executed: 3, at_ms: 0 },
    ];
    expect([...(testRunOf(DEF, stopped).end?.ahead ?? [])].sort()).toEqual(['gate', 'tell']);
    // Only a stop cuts a run short; a run that ended on its own leads nowhere further.
    const done = [...stopped.slice(0, 4), end('succeeded', 0)];
    expect(testRunOf(DEF, done).end?.ahead.size).toBe(0);
  });

  it('REQ-517: playback steps that change no pill keep the same states', () => {
    const events: SimulationEvent[] = [
      step(1, 'classify', 'retry', 0, { error: { code: 'x', message: 'down' } }),
      step(1, 'classify', 'retry', 2000, { attempt: 2, error: { code: 'x', message: 'down' } }),
      step(1, 'classify', 'succeeded', 4000, { attempt: 3 }),
    ];
    const at = (n: number) => testStatesOf(testRunOf(DEF, events, n));
    expect(at(1)?.get('classify')).toBe('running');
    expect(sameTestStates(at(1), at(2))).toBe(true);
    expect(sameTestStates(at(2), at(3))).toBe(false);
    expect(sameTestStates(null, null)).toBe(true);
    expect(sameTestStates(at(1), null)).toBe(false);
    expect(testStatesOf(null)).toBeNull();
  });
});
