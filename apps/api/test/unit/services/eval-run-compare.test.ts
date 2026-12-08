import { describe, expect, it } from 'vitest';
import { compareResults, type EvalResult } from '../../../src/services/eval-run-service.js';

// REQ-501 part one (D-1677): two runs of a suite compared case by case, matched by case id.

function result(
  caseIndex: number,
  caseId: string,
  outcome: EvalResult['outcome'],
  output: unknown = null,
): EvalResult {
  return {
    caseIndex,
    caseId,
    outcome,
    output,
    mismatched: outcome === 'fail' ? ['category'] : [],
    errorCode: outcome === 'error' ? 'ai_schema_invalid' : null,
    modelReturned: 'm',
    promptTokens: 1,
    completionTokens: 1,
    costMicros: null,
    latencyMs: 1,
  };
}

describe('compareResults', () => {
  it('REQ-501: sorts each case into fixed, broke, answer changed or unchanged, with the pass-rate delta', () => {
    const base = [
      result(0, 'a', 'pass', { category: 'billing' }),
      result(1, 'b', 'fail', { category: 'bug' }),
      result(2, 'c', 'pass', { category: 'billing', urgent: true }),
      result(3, 'd', 'fail', { category: 'bug' }),
      result(4, 'e', 'fail', { category: 'bug' }),
    ];
    const head = [
      result(0, 'a', 'pass', { category: 'billing' }),
      result(1, 'b', 'pass', { category: 'billing' }),
      result(2, 'c', 'fail', { category: 'bug' }),
      result(3, 'd', 'fail', { category: 'other' }),
      result(4, 'e', 'error'),
    ];
    const diff = compareResults(base, head);
    expect(diff.changes.map((c) => [c.caseId, c.change])).toEqual([
      ['b', 'fixed'],
      ['c', 'broke'],
      ['d', 'answer_changed'],
      ['e', 'answer_changed'],
    ]);
    expect(diff.counts).toEqual({
      compared: 5,
      fixed: 1,
      broke: 1,
      answerChanged: 2,
      unchanged: 1,
    });
    expect(diff.passRate).toEqual({ base: 0.4, head: 0.4, delta: 0 });
  });

  it('REQ-501: another error code, or other wrong fields for the same answer, is an answer change', () => {
    const timeout = { ...result(0, 'a', 'error'), errorCode: 'ai_timeout' };
    const schema = { ...result(0, 'a', 'error'), errorCode: 'ai_schema_invalid' };
    const wrongA = { ...result(1, 'b', 'fail', { category: 'bug' }), mismatched: ['category'] };
    const wrongB = { ...result(1, 'b', 'fail', { category: 'bug' }), mismatched: ['urgent'] };
    const diff = compareResults([timeout, wrongA], [schema, wrongB]);
    expect(diff.changes.map((c) => [c.caseId, c.change])).toEqual([
      ['a', 'answer_changed'],
      ['b', 'answer_changed'],
    ]);
  });

  it('REQ-501: an answer with the same values in another key order is unchanged', () => {
    const diff = compareResults(
      [result(0, 'a', 'pass', { category: 'billing', urgent: false })],
      [result(0, 'a', 'pass', { urgent: false, category: 'billing' })],
    );
    expect(diff.changes).toEqual([]);
    expect(diff.counts.unchanged).toBe(1);
  });

  it('REQ-501: cases are matched by id across versions, and a case one run lacks is listed, not scored', () => {
    const base = [result(0, 'a', 'pass'), result(1, 'gone', 'pass'), result(2, 'b', 'fail')];
    // The head version reordered its cases and added one.
    const head = [result(0, 'b', 'pass'), result(1, 'a', 'pass'), result(2, 'new', 'fail')];
    const diff = compareResults(base, head);
    expect(diff.changes.map((c) => [c.caseId, c.change])).toEqual([['b', 'fixed']]);
    expect(diff.onlyInBase).toEqual(['gone']);
    expect(diff.onlyInHead).toEqual(['new']);
    expect(diff.passRate).toEqual({ base: 0.5, head: 1, delta: 0.5 });
  });

  it('REQ-501: with no case scored by both, the pass rates and delta are null', () => {
    const diff = compareResults([], [result(0, 'a', 'pass')]);
    expect(diff.passRate).toEqual({ base: null, head: null, delta: null });
    expect(diff.counts.compared).toBe(0);
  });
});
