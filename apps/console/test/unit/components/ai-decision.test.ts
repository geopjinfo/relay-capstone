import type { AiCallAttempt, Step } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { aiDecision } from '../../../src/components/ai-decision.js';
import { stepOf, workflowFor } from '../../support/fixtures.js';

const definition = workflowFor('wf_support_triage').definition;

function call(n: 1 | 2, raw: string, errors: string[] = []): AiCallAttempt {
  return {
    kind: 'ai_call',
    call: n,
    prompt_version: 'p1',
    model_requested: 'mock-small',
    model_returned: 'mock-small',
    messages: [{ role: 'user', content: 'classify' }],
    raw_text: raw,
    validation_errors: errors,
    tokens: { prompt: 10, completion: 4 },
    finish_reason: 'stop',
  };
}

const ok = { category: 'refund_request', priority: 'high', summary: 'Wants money back' };

function classify(over: Partial<Step> = {}): Step {
  return stepOf({
    step_seq: 1,
    node_id: 'classify',
    type: 'ai',
    output: ok,
    tokens: { prompt: 10, completion: 4 },
    attempts: [call(1, JSON.stringify(ok))],
    ...over,
  });
}

const route = (seq: number, result: boolean): Step =>
  stepOf({ step_seq: seq, node_id: 'route', type: 'condition', output: { result } });

describe('AI decision card model', () => {
  it('REQ-370: a step that matched on the first try has no repair and no first-try errors', () => {
    const d = aiDecision(classify(), definition, [classify(), route(2, true)]);
    expect(d.firstTry).toEqual({ kind: 'passed' });
    expect(d.repair).toBeNull();
  });

  it('REQ-370: a repaired step lists call 1’s errors and diffs the two outputs by field', () => {
    const first = { category: 'refund', priority: 'high', summary: 'Wants money back' };
    const step = classify({
      attempts: [
        call(1, JSON.stringify(first), ['/category: must be equal to one of the allowed values']),
        call(2, JSON.stringify(ok)),
      ],
    });
    const d = aiDecision(step, definition, [step]);
    expect(d.firstTry).toEqual({
      kind: 'repaired',
      errors: ['/category: must be equal to one of the allowed values'],
    });
    expect(d.repair?.filter((r) => r.changed).map((r) => [r.field, r.before, r.after])).toEqual([
      ['category', 'refund', 'refund_request'],
    ]);
  });

  it('REQ-370: neither call matching says so, and text that isn’t JSON compares whole', () => {
    const step = classify({
      status: 'failed',
      output: null,
      attempts: [call(1, 'not json', ['must be object']), call(2, 'still not', ['must be object'])],
    });
    const d = aiDecision(step, definition, [step]);
    expect(d.firstTry).toEqual({ kind: 'failed', errors: ['must be object'] });
    expect(d.repair).toEqual([
      { field: 'value', before: 'not json', after: 'still not', changed: true },
    ]);
    expect(d.choices).toEqual([]);
  });

  it('REQ-370: choices are the enum fields with the value picked and the allowed values', () => {
    expect(aiDecision(classify(), definition, []).choices).toEqual([
      {
        field: 'category',
        value: 'refund_request',
        options: ['refund_request', 'complaint', 'question'],
      },
      { field: 'priority', value: 'high', options: ['low', 'medium', 'high'] },
    ]);
  });

  it('REQ-370: the way taken is the first later condition that reads the output, with its branch', () => {
    const steps = [classify(), route(2, false)];
    expect(aiDecision(classify(), definition, steps).way).toEqual({
      kind: 'condition',
      stepSeq: 2,
      nodeId: 'route',
      result: false,
      went: 'notify_support',
    });
  });

  it('REQ-370: with no condition reading it, the way is the next step, or nothing ran after', () => {
    const notify = stepOf({ step_seq: 2, node_id: 'notify_support', type: 'notify' });
    expect(aiDecision(classify(), definition, [classify(), notify]).way).toEqual({
      kind: 'next',
      stepSeq: 2,
      nodeId: 'notify_support',
    });
    expect(aiDecision(classify(), definition, [classify()]).way).toEqual({ kind: 'none' });
  });

  it('REQ-370: a loop never borrows the condition of a later pass of the same step', () => {
    const later = classify({ step_seq: 3 });
    const steps = [
      classify(),
      stepOf({ step_seq: 2, node_id: 'notify_support', type: 'notify' }),
      later,
      route(4, true),
    ];
    expect(aiDecision(classify(), definition, steps).way).toEqual({
      kind: 'next',
      stepSeq: 2,
      nodeId: 'notify_support',
    });
    expect(aiDecision(later, definition, steps).way).toMatchObject({
      kind: 'condition',
      stepSeq: 4,
    });
  });

  it('REQ-370: a retried step reads its last attempt’s calls, and a missing repair says so', () => {
    const step = classify({
      attempt: 2,
      attempts: [
        call(1, '{}', ['/ must have required property category']),
        call(1, JSON.stringify(ok)),
      ],
    });
    expect(aiDecision(step, definition, [step]).firstTry).toEqual({ kind: 'passed' });
    expect(aiDecision(step, definition, [step]).repair).toBeNull();
    const unrepaired = classify({ status: 'failed', attempts: [call(1, '{}', ['bad'])] });
    expect(aiDecision(unrepaired, definition, [unrepaired]).firstTry).toEqual({
      kind: 'unrepaired',
      errors: ['bad'],
    });
  });

  it('REQ-370: a fenced reply is unwrapped before the repair diff, as the engine does', () => {
    const first = { ...ok, category: 'refund' };
    const step = classify({
      attempts: [
        call(1, '```json\n' + JSON.stringify(first) + '\n```', ['/category: not allowed']),
        call(2, JSON.stringify(ok)),
      ],
    });
    expect(
      aiDecision(step, definition, [step])
        .repair?.filter((r) => r.changed)
        .map((r) => r.field),
    ).toEqual(['category']);
  });
});
