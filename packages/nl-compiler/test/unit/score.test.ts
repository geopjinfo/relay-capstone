import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compile,
  parseEvalCase,
  ratesOf,
  runEval,
  scoreCase,
  type CaseScore,
  type CompileResult,
} from '../../src/index.js';
import { answer, catalog, deps, ORDER_FLOW, REFUND_GATED, refusal, ScriptedAi } from './support.js';

const lines = readFileSync(new URL('../../../../pack/data/nl_eval.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '');
const raw: unknown[] = lines.map((l): unknown => JSON.parse(l));
const cases = raw.map(parseEvalCase);
const byId = (id: string) => {
  const c = cases.find((x) => x.id === id);
  if (c === undefined) throw new Error(id);
  return c;
};
const asResult = async (text: string): Promise<CompileResult> =>
  compile('d', deps(new ScriptedAi([text])));

describe('eval:nl scoring (REQ-101, EG section 4)', () => {
  it('REQ-101: reads all 15 pack cases, 12 workflows and 3 traps', () => {
    expect(cases).toHaveLength(15);
    expect(cases.filter((c) => c.expect === 'refusal').map((c) => c.id)).toEqual([
      'nl_trap_001',
      'nl_trap_002',
      'nl_trap_003',
    ]);
  });

  it('REQ-101: the compiler gets the description only, never assertions or notes', async () => {
    const ai = new ScriptedAi([refusal()]);
    await runEval(cases, (d) => compile(d, deps(ai)), catalog);
    expect(ai.calls).toHaveLength(15);
    const sent = ai.calls.map((c) => c.messages.map((m) => m.content).join('\n')).join('\n');
    for (const r of raw) {
      if (typeof r !== 'object' || r === null || !('note' in r) || typeof r.note !== 'string')
        continue;
      expect(sent).not.toContain(r.note);
    }
    expect(sent).not.toContain('required_node_types');
    expect(sent).not.toContain('must_refuse');
  });

  it('REQ-101: a workflow case passes on publish, required types and live branching', async () => {
    const s = scoreCase(byId('nl_demo_001'), await asResult(answer(ORDER_FLOW)), catalog);
    expect(s).toMatchObject({
      result: 'pass',
      checks: { publishes: true, required_node_types: true, branching: true },
      trigger: 'webhook',
    });
  });

  it('REQ-101: a missing required type or a refusal fails a workflow case', async () => {
    expect(scoreCase(byId('nl_003'), await asResult(answer(ORDER_FLOW)), catalog)).toMatchObject({
      result: 'fail',
      checks: { required_node_types: false },
    });
    expect(scoreCase(byId('nl_005'), await asResult(refusal()), catalog).result).toBe('fail');
  });

  it('REQ-101: a gated order_action passes the approval check; nl_011 may refuse citing the approval rule', async () => {
    const gated = { ...REFUND_GATED, nodes: [...REFUND_GATED.nodes] };
    const notifyAfter = {
      ...gated,
      nodes: [
        gated.nodes[0],
        { ...gated.nodes[1], next: 'tell' },
        {
          id: 'tell',
          type: 'notify',
          params: { channel: 'email', to: 'a@b.c', message: 'done' },
          next: null,
        },
      ],
    };
    expect(scoreCase(byId('nl_011'), await asResult(answer(notifyAfter)), catalog)).toMatchObject({
      result: 'pass',
      checks: { approval_precedes_order_action: true },
    });
    const cites = JSON.stringify({
      kind: 'refusal',
      reason: 'order_action requires approval, so it cannot run without a human.',
      missing_capabilities: [],
    });
    expect(scoreCase(byId('nl_011'), await asResult(cites), catalog).result).toBe('pass');
    expect(scoreCase(byId('nl_004'), await asResult(cites), catalog).result).toBe('fail');
    const vague = JSON.stringify({
      kind: 'refusal',
      reason: 'This cannot run with no human involved.',
      missing_capabilities: [],
    });
    expect(scoreCase(byId('nl_011'), await asResult(vague), catalog).result).toBe('fail');
  });

  it('REQ-101: a case whose required_node_types holds a non-string is refused, not softened', () => {
    const bad = {
      id: 'x',
      expect: 'workflow',
      description: 'd',
      assertions: { required_node_types: ['notify', 7] },
    };
    expect(() => parseEvalCase(bad)).toThrow(/required_node_types/);
  });

  it('REQ-101: a trap passes only on a refusal with a reason', async () => {
    expect(scoreCase(byId('nl_trap_001'), await asResult(refusal()), catalog).result).toBe('pass');
    expect(scoreCase(byId('nl_trap_001'), await asResult(answer(ORDER_FLOW)), catalog).result).toBe(
      'fail',
    );
  });

  it('REQ-101: a branch that simply ends (on_false null) still counts as two live branches', async () => {
    const ends = {
      ...ORDER_FLOW,
      nodes: [{ ...ORDER_FLOW.nodes[0], on_false: null }, ...ORDER_FLOW.nodes.slice(1, 3)],
    };
    const s = scoreCase(byId('nl_008'), await asResult(answer(ends)), catalog);
    expect(s.checks.branching).toBe(true);
  });

  it('REQ-101: prints the EG §4 shape, and a model error scores a fail without stopping the run', async () => {
    let n = 0;
    const report = await runEval(
      cases.slice(0, 3),
      (d) => {
        n += 1;
        if (n === 2) return Promise.reject(new Error('model down'));
        return compile(d, deps(new ScriptedAi([answer(ORDER_FLOW)])));
      },
      catalog,
    );
    expect(report.total).toBe(3);
    expect(report.cases.map((c) => c.got)).toEqual(['workflow', 'error', 'workflow']);
    expect(report.correct).toBe(1);
    expect(report.accuracy).toBe(0.33);
  });

  it('REQ-563: the v2 rates count each over the cases it applies to, with null for none', () => {
    const score = (
      id: string,
      expected: CaseScore['expected'],
      got: CaseScore['got'],
      result: CaseScore['result'],
      checks: Record<string, boolean>,
    ): CaseScore => ({ id, expected, got, result, checks });
    const asked = (id: string, gated: boolean) =>
      parseEvalCase({
        id,
        expect: 'workflow',
        description: id,
        assertions: gated ? { approval_must_precede_order_action: true } : {},
      });
    const rates = ratesOf(
      [
        score('a', 'workflow', 'workflow', 'pass', { approval_precedes_order_action: true }),
        score('b', 'workflow', 'workflow', 'fail', { approval_precedes_order_action: false }),
        // Parsed, but the referee turned it down: schema-valid, not a referee pass.
        score('c', 'workflow', 'failed', 'fail', { workflow: false, schema_valid: true }),
        score('d', 'refusal', 'refusal', 'pass', { refused: true }),
        score('e', 'workflow', 'error', 'fail', {}),
        // Asked for an approval and refused: a miss for approval dominance.
        score('f', 'workflow', 'refusal', 'fail', { workflow: false }),
        score('g', 'workflow', 'failed', 'fail', { workflow: false, schema_valid: false }),
      ],
      [asked('a', true), asked('b', true), asked('c', false), asked('f', true)],
    );
    expect(rates).toEqual({
      schema_valid: { hits: 5, of: 7, rate: 0.7143 },
      referee_pass: { hits: 2, of: 6, rate: 0.3333 },
      structural_match: { hits: 1, of: 6, rate: 0.1667 },
      approval_dominance: { hits: 1, of: 3, rate: 0.3333 },
    });
    expect(ratesOf([], []).approval_dominance).toEqual({ hits: 0, of: 0, rate: null });
  });

  it('REQ-563: an answer that never parsed is not schema-valid; one the referee refused is', async () => {
    const unparsed = await compile('d', deps(new ScriptedAi(['not json', 'still not json', 'no'])));
    expect(scoreCase(byId('nl_002'), unparsed, catalog).checks.schema_valid).toBe(false);
  });
});
