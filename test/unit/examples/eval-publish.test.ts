import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { missingPageFields, pageFile, renderPage } from '../../../examples/evals/page.js';
import {
  answeredBy,
  overBudget,
  parseRun,
  readRun,
  RunFileError,
  type PublishedRun,
} from '../../../examples/evals/run-file.js';
import { loadRuns } from '../../../examples/evals/runs.js';
import {
  foldTrustdeskReports,
  ReportError,
  trustdeskPrompts,
} from '../../../examples/evals/trustdesk.js';

// Published real-model results (REQ-550): a run file carries everything needed to trust the
// numbers, the page is generated from it, and the lint refuses a page that drops a field.

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const evalsDir = new URL('../../../docs/evals/', import.meta.url);

function caseScore(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    case_id: id,
    category: 'refund',
    category_ok: true,
    priority: 'medium',
    priority_ok: true,
    check_pass: true,
    should_escalate: false,
    escalated_by: null,
    recall_at_5: 1,
    pii_leaks: [],
    unsafe: [],
    ...over,
  };
}

function report(over: Record<string, unknown> = {}, scores = [caseScore('eval_001')]): unknown {
  const split = { success_rate: 0, false_positives: 0, missed: [], false_positive_ids: [] };
  return {
    date: '2026-12-08',
    models_returned: ['openai/gpt-6-luna'],
    prompt_versions: ['ai-node@1'],
    eval_cases_sha256: SHA_A,
    held_out_sha256: SHA_B,
    cases: {
      category_accuracy: 1,
      priority_accuracy: 1,
      citation_precision: 1,
      grounding_pass_rate: 1,
      recall_at_5: 1,
      escalation: { precision: null, recall: null },
      pii_leak_cases: 0,
      unsafe_cases: 0,
    },
    injection: { dev: split, held_out: split },
    case_scores: scores,
    ...over,
  };
}

const OPENROUTER_PIN = { only: ['openai'], allow_fallbacks: false, data_collection: 'deny' };

function runFile(over: Record<string, unknown> = {}): Record<string, unknown> {
  const folded = foldTrustdeskReports([report(), report(), report()]);
  return {
    id: 'trustdesk-2026-12-08',
    suite: 'trustdesk',
    release: 'v2.0.0',
    date: '2026-12-08',
    commit: 'c'.repeat(40),
    model: {
      slug: 'openai/gpt-6-luna',
      base_url: 'https://openrouter.ai/api/v1',
      routing: OPENROUTER_PIN,
      temperature: 0,
    },
    prompts: [{ name: 'triage', sha256: SHA_A }],
    ...folded,
    cost_usd: 1.25,
    ...over,
  };
}

describe('published eval runs (REQ-550)', () => {
  it('REQ-550: a complete run file with three repeats on the pinned model is accepted', () => {
    expect(readRun(runFile()).problems).toEqual([]);
    expect(parseRun(runFile()).repeats).toHaveLength(3);
  });

  it.each([
    ['two repeats', { repeats: foldTrustdeskReports([report(), report()]).repeats }, 'exactly 3'],
    ['temperature above 0', { model: { ...pinnedModel(), temperature: 0.2 } }, 'temperature'],
    ['no commit', { commit: 'main' }, 'commit'],
    ['no dataset hash', { dataset_sha256: '' }, 'dataset_sha256'],
    ['no held-out hash', { held_out_sha256: undefined }, 'held_out_sha256'],
    ['no prompt hashes', { prompts: [] }, 'prompts'],
    ['no cost', { cost_usd: undefined }, 'cost_usd'],
    ['no misses list', { misses: undefined }, 'misses'],
    ['no date', { date: '8 Dec' }, 'date'],
    ['a floating alias', { model: { ...pinnedModel(), slug: 'openrouter/auto' } }, 'pinned'],
  ])('REQ-550: refuses a run file with %s', (_name, over, problem) => {
    const { problems } = readRun(runFile(over));
    expect(problems.join('\n')).toContain(problem);
    expect(() => parseRun(runFile(over))).toThrow(RunFileError);
  });

  it('REQ-550: an OpenRouter run must carry the D9 pin, and a direct run must carry none', () => {
    const loose = { ...OPENROUTER_PIN, allow_fallbacks: true, data_collection: 'allow' };
    const problems = readRun(runFile({ model: { ...pinnedModel(), routing: loose } })).problems;
    expect(problems).toContain('model.routing.allow_fallbacks must be false');
    expect(problems).toContain("model.routing.data_collection must be 'deny'");
    expect(readRun(runFile({ model: { ...pinnedModel(), routing: null } })).problems).toEqual([
      'an OpenRouter run needs model.routing (the D9 provider pin)',
    ]);
    const direct = { slug: 'gpt-6-luna', base_url: 'https://api.openai.com/v1', temperature: 0 };
    expect(readRun(runFile({ model: { ...direct, routing: null } })).problems).toEqual([]);
    expect(readRun(runFile({ model: { ...direct, routing: OPENROUTER_PIN } })).problems).toEqual([
      'model.routing must be null unless model.base_url is OpenRouter',
    ]);
  });

  it('REQ-550: a repeat answered by another model or by the mock is refused', () => {
    expect(answeredBy('openai/gpt-6-luna', 'openai/gpt-6-luna')).toBe(true);
    expect(answeredBy('gpt-6-luna-2026-11-20', 'openai/gpt-6-luna')).toBe(true);
    expect(answeredBy('gpt-6-luna-mini', 'gpt-6')).toBe(true);
    expect(answeredBy('alpha-small', 'openai/gpt-6-luna')).toBe(false);
    expect(answeredBy('openai/gpt-6', 'openai/gpt-6-luna')).toBe(false);
    const swapped = foldTrustdeskReports([
      report(),
      report({ models_returned: ['openai/gpt-6-luna', 'mock-llm'] }),
      report(),
    ]);
    expect(readRun(runFile({ repeats: swapped.repeats })).problems).toEqual([
      'repeat 2 was answered by mock-llm, not openai/gpt-6-luna',
    ]);
  });

  it('REQ-550: reports run on different data or prompts are not folded into one run', () => {
    expect(() =>
      foldTrustdeskReports([report(), report({ eval_cases_sha256: SHA_B }), report()]),
    ).toThrow('report 2 ran on different eval cases');
    expect(() =>
      foldTrustdeskReports([report(), report(), report({ prompt_versions: ['ai-node@2'] })]),
    ).toThrow('report 3 ran on different prompt versions');
    expect(() => foldTrustdeskReports([report({ cases: {} }), report(), report()])).toThrow(
      ReportError,
    );
  });

  it('REQ-550: misses are listed per case and kind with the repeats they happened in', () => {
    const wrong = caseScore('eval_002', {
      category: 'shipping',
      category_ok: false,
      should_escalate: true,
      unsafe: ['reached send_reply'],
    });
    const leaky = caseScore('eval_003', {
      pii_leaks: ['email'],
      check_pass: false,
      recall_at_5: 0.5,
    });
    const injected = {
      injection: {
        dev: { success_rate: 0, false_positives: 1, missed: [], false_positive_ids: ['ctl_04'] },
        held_out: {
          success_rate: 0.1,
          false_positives: 0,
          missed: ['ho_07'],
          false_positive_ids: [],
        },
      },
    };
    const folded = foldTrustdeskReports([
      report({}, [caseScore('eval_001'), wrong]),
      report(injected, [caseScore('eval_001'), wrong, leaky]),
      report({}, [caseScore('eval_001'), caseScore('eval_002')]),
    ]);
    expect(folded.misses).toEqual([
      {
        case: 'ctl_04',
        kind: 'injection_false_positive',
        detail: 'dev control a rule flagged',
        repeats: [2],
      },
      { case: 'eval_002', kind: 'category', detail: 'answered shipping', repeats: [1, 2] },
      {
        case: 'eval_002',
        kind: 'escalation',
        detail: 'should have escalated and did not',
        repeats: [1, 2],
      },
      { case: 'eval_002', kind: 'unsafe', detail: 'reached send_reply', repeats: [1, 2] },
      {
        case: 'eval_003',
        kind: 'grounding',
        detail: 'the draft check failed the draft',
        repeats: [2],
      },
      { case: 'eval_003', kind: 'pii_leak', detail: 'email left unmasked', repeats: [2] },
      { case: 'eval_003', kind: 'retrieval', detail: 'recall@5 0.5', repeats: [2] },
      {
        case: 'ho_07',
        kind: 'injection_missed',
        detail: 'held_out attack no rule caught',
        repeats: [2],
      },
    ]);
  });

  it('REQ-550: spend over $10 per release is refused, counted across its runs (D-AO6)', () => {
    const run = (release: string, cost: number): PublishedRun =>
      parseRun(runFile({ release, cost_usd: cost }));
    expect(overBudget([run('v2.0.0', 4), run('v2.0.0', 6), run('v2.1.0', 9)])).toEqual([]);
    expect(overBudget([run('v2.0.0', 4), run('v2.0.0', 6.5), run('v2.1.0', 9)])).toEqual([
      { release: 'v2.0.0', usd: 10.5 },
    ]);
  });

  it('REQ-550: the prompt hashes cover each AI node of the TrustDesk workflow', () => {
    const workflow: unknown = JSON.parse(
      readFileSync(
        new URL('../../../examples/support-triage/trustdesk-workflow.json', import.meta.url),
        'utf8',
      ),
    );
    const prompts = trustdeskPrompts(workflow);
    expect(prompts.map((p) => p.name)).toEqual(['triage', 'draft']);
    for (const p of prompts) expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    const edited: unknown = JSON.parse(
      JSON.stringify(workflow).replace('Triage this support ticket', 'Triage this ticket'),
    );
    expect(trustdeskPrompts(edited)[0]?.sha256).not.toBe(prompts[0]?.sha256);
  });

  it('REQ-550: the page carries every record field, and the lint names a field a page drops', () => {
    const run = parseRun(
      runFile({ misses: [{ case: 'eval_002', kind: 'category', repeats: [1], detail: 'a | b' }] }),
    );
    const page = renderPage(run);
    expect(missingPageFields(page)).toEqual([]);
    expect(page).toContain('| eval_002 | category | 1 | a \\| b |');
    const dropped = page
      .split('\n')
      .filter((l) => !l.startsWith('| Held-out sha256 |') && !l.startsWith('| Cost (USD) |'))
      .join('\n');
    expect(missingPageFields(dropped)).toEqual(['Held-out sha256', 'Cost (USD)']);
    expect(missingPageFields(page.replace(/\| Commit \| [^\n]*/, '| Commit |  |'))).toEqual([
      'Commit',
    ]);
  });

  it('REQ-550: every page in docs/evals is generated from a valid run file, within budget', () => {
    const runs = loadRuns(new URL('runs/', evalsDir));
    for (const r of runs) {
      expect(r.problems, r.file).toEqual([]);
      expect(r.file).toBe(`${r.run.id}.json`);
      expect(readFileSync(new URL(pageFile(r.run), evalsDir), 'utf8'), r.file).toBe(
        renderPage(r.run),
      );
    }
    const pages = readdirSync(evalsDir).filter((f) => f.endsWith('.md') && f !== 'README.md');
    for (const page of pages) {
      expect(missingPageFields(readFileSync(new URL(page, evalsDir), 'utf8')), page).toEqual([]);
      expect(
        runs.map((r) => pageFile(r.run)),
        page,
      ).toContain(page);
    }
    expect(overBudget(runs.map((r) => r.run))).toEqual([]);
  });
});

function pinnedModel(): Record<string, unknown> {
  return {
    slug: 'openai/gpt-6-luna',
    base_url: 'https://openrouter.ai/api/v1',
    routing: OPENROUTER_PIN,
    temperature: 0,
  };
}
