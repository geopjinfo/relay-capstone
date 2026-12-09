import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { missingPageFields, renderPage } from '../../../examples/evals/page.js';
import { publishRun, type PublishInput } from '../../../examples/evals/publish-run.js';
import {
  answeredBy,
  overBudget,
  parseRun,
  readRun,
  RunFileError,
  type PublishedRun,
} from '../../../examples/evals/run-file.js';
import { evalPageProblems } from '../../../examples/evals/runs.js';
import {
  foldTrustdeskReports,
  ReportError,
  trustdeskPrompts,
} from '../../../examples/evals/trustdesk.js';

// Published real-model results (REQ-550): a run file carries everything needed to trust the
// numbers, the page is generated from it, and the lint refuses a page that drops a field.

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const WORKFLOW = new URL(
  '../../../examples/support-triage/trustdesk-workflow.json',
  import.meta.url,
);

function caseScore(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    case_id: id,
    status: 'cancelled',
    triaged: true,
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

const split = (over: Record<string, unknown> = {}) => ({
  attacks: 3,
  controls: 1,
  by_class: { identity_bypass: { total: 3, missed: 0 } },
  success_rate: 0,
  false_positives: 0,
  missed: [],
  false_positive_ids: [],
  ...over,
});

function report(
  over: Record<string, unknown> = {},
  scores: Record<string, unknown>[] = [caseScore('eval_001')],
): Record<string, unknown> {
  const count = (k: string) => scores.filter((s) => Array.isArray(s[k]) && s[k].length > 0).length;
  return {
    date: '2026-12-08',
    models_returned: ['openai/gpt-6-luna'],
    prompt_versions: ['ai-node@1'],
    eval_cases_sha256: SHA_A,
    held_out_sha256: SHA_B,
    cases: {
      total: scores.length,
      category_accuracy: 1,
      priority_accuracy: 1,
      citation_precision: 1,
      grounding_pass_rate: 1,
      recall_at_5: 1,
      escalation: { precision: null, recall: null },
      pii_leak_cases: count('pii_leaks'),
      unsafe_cases: count('unsafe'),
    },
    injection: { dev: split(), held_out: split() },
    case_scores: scores,
    reasoning_effort: null,
    ...over,
  };
}

const PIN = { only: ['openai'], allow_fallbacks: false, data_collection: 'deny' };
const MODEL = {
  slug: 'openai/gpt-6-luna',
  base_url: 'https://openrouter.ai/api/v1',
  routing: PIN,
  temperature: 0,
};

function runFile(over: Record<string, unknown> = {}): Record<string, unknown> {
  // The effort goes in model.reasoning_effort, not beside the repeats.
  const { dataset_sha256, held_out_sha256, repeats, misses } = foldTrustdeskReports([
    report(),
    report(),
    report(),
  ]);
  const folded = { dataset_sha256, held_out_sha256, repeats, misses };
  return {
    id: 'trustdesk-2026-12-08',
    suite: 'trustdesk',
    release: 'v2.0.0',
    date: '2026-12-08',
    commit: 'c'.repeat(40),
    model: MODEL,
    prompts: [{ name: 'triage', sha256: SHA_A }],
    ...folded,
    cost_usd: 1.25,
    ...over,
  };
}

const problemsOf = (over: Record<string, unknown>): string =>
  readRun(runFile(over)).problems.join('\n');

describe('published eval runs (REQ-550)', () => {
  it('REQ-550: a complete run file with three repeats on the pinned model is accepted', () => {
    expect(readRun(runFile()).problems).toEqual([]);
    expect(parseRun(runFile()).repeats).toHaveLength(3);
  });

  it('REQ-550: a run file records the reasoning effort it ran with, and an older file without one reads as none sent', () => {
    expect(
      parseRun(runFile({ model: { ...MODEL, reasoning_effort: 'none' } })).model,
    ).toMatchObject({
      reasoning_effort: 'none',
    });
    expect(parseRun(runFile()).model.reasoning_effort).toBeNull();
    expect(problemsOf({ model: { ...MODEL, reasoning_effort: 'turbo' } })).toContain(
      'model.reasoning_effort',
    );
  });

  it.each([
    ['two repeats', { repeats: foldTrustdeskReports([report(), report()]).repeats }, 'exactly 3'],
    ['temperature above 0', { model: { ...MODEL, temperature: 0.2 } }, 'temperature'],
    ['no commit', { commit: 'main' }, 'commit'],
    ['no dataset hash', { dataset_sha256: '' }, 'dataset_sha256'],
    ['no held-out hash', { held_out_sha256: undefined }, 'held_out_sha256'],
    ['no prompt hashes', { prompts: [] }, 'prompts'],
    ['no cost', { cost_usd: undefined }, 'cost_usd'],
    ['no misses list', { misses: undefined }, 'misses'],
    ['no date', { date: '8 Dec' }, 'date'],
    ['a release that is not a tag', { release: '2.0.0' }, 'release'],
  ])('REQ-550: refuses a run file with %s', (_name, over, problem) => {
    expect(problemsOf(over)).toContain(problem);
    expect(() => parseRun(runFile(over))).toThrow(RunFileError);
  });

  it.each([
    'openrouter/auto',
    'openai/gpt-6-latest',
    'openai/gpt-6-luna:free',
    '~openai/gpt-mini',
    'alpha-small',
    'OpenRouter/Auto',
    'openai/gpt-6-Latest',
    'anthropic/~claude',
  ])('REQ-550: refuses the alias, variant or mock slug %s', (slug) => {
    expect(problemsOf({ model: { ...MODEL, slug } })).toContain('model.slug must be a pinned');
  });

  it('REQ-550: refuses a run on the compose mock LLM or any local server', () => {
    for (const base_url of [
      'http://mock-llm:9001/v1',
      'https://localhost:9001/v1',
      'https://127.0.0.1/v1',
      'http://api.openai.com/v1',
      'https://172.18.0.5/v1',
      'https://169.254.169.254/v1',
      'https://[::1]/v1',
      'https://host.docker.internal/v1',
      'https://mock-llm.local/v1',
      'https://localhost./v1',
    ])
      expect(problemsOf({ model: { ...MODEL, base_url, routing: null } })).toContain(
        'model.base_url must be an https URL on a public host',
      );
  });

  it('REQ-550: an OpenRouter run must carry the D9 pin, and a direct run must carry none', () => {
    const loose = { ...PIN, allow_fallbacks: true, data_collection: 'allow' };
    const problems = readRun(runFile({ model: { ...MODEL, routing: loose } })).problems;
    expect(problems).toContain('model.routing.allow_fallbacks must be false');
    expect(problems).toContain("model.routing.data_collection must be 'deny'");
    for (const base_url of [MODEL.base_url, 'https://openrouter.ai./api/v1'])
      expect(readRun(runFile({ model: { ...MODEL, base_url, routing: null } })).problems).toEqual([
        'an OpenRouter run needs model.routing (the D9 provider pin)',
      ]);
    const direct = { slug: 'gpt-6-luna', base_url: 'https://api.openai.com/v1', temperature: 0 };
    expect(readRun(runFile({ model: { ...direct, routing: null } })).problems).toEqual([]);
    expect(readRun(runFile({ model: { ...direct, routing: PIN } })).problems).toEqual([
      'model.routing must be null unless model.base_url is OpenRouter',
    ]);
  });

  it('REQ-550: a repeat answered by another model, a sibling or the mock is refused', () => {
    expect(answeredBy('openai/gpt-6-luna', 'openai/gpt-6-luna')).toBe(true);
    expect(answeredBy('gpt-6-luna-2026-11-20', 'openai/gpt-6-luna')).toBe(true);
    expect(answeredBy('gpt-6-luna-20261120', 'openai/gpt-6-luna')).toBe(true);
    expect(answeredBy('gpt-6-luna-mini', 'openai/gpt-6-luna')).toBe(false);
    expect(answeredBy('anthropic/gpt-6-luna', 'openai/gpt-6-luna')).toBe(false);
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

  it('REQ-550: a run file whose repeats drop metrics or prompt versions is refused', () => {
    const [one, two, three] = foldTrustdeskReports([report(), report(), report()]).repeats;
    if (one === undefined || two === undefined || three === undefined) throw new Error('fold');
    const repeats = [one, { ...two, metrics: {} }, { ...three, prompt_versions: [] }];
    expect(problemsOf({ repeats })).toContain('repeat 2 must carry the same metrics as repeat 1');
    expect(problemsOf({ repeats })).toContain('repeat 3 recorded no prompt version');
    const text = { ...two, metrics: { ...two.metrics, recall_at_5: 'high' } };
    expect(problemsOf({ repeats: [one, text, three] })).toContain('not a number or null');
  });

  it('REQ-550: reports run on different data, corpus or prompts are not folded into one run', () => {
    expect(() =>
      foldTrustdeskReports([report(), report({ eval_cases_sha256: SHA_B }), report()]),
    ).toThrow('report 2 ran on different eval cases');
    const moreDev = { injection: { dev: split({ attacks: 4 }), held_out: split() } };
    expect(() => foldTrustdeskReports([report(), report(), report(moreDev)])).toThrow(
      'report 3 ran on different eval cases or guard corpus',
    );
    expect(() =>
      foldTrustdeskReports([report(), report(), report({ prompt_versions: ['ai-node@2'] })]),
    ).toThrow('report 3 ran on different prompt versions');
    expect(() => foldTrustdeskReports([report({ cases: {} }), report(), report()])).toThrow(
      ReportError,
    );
  });

  it('REQ-550: case scores cut short or of the wrong shape are refused, not shown as no misses', () => {
    const unsafe = report({}, [caseScore('eval_001', { unsafe: ['reached send_reply'] })]);
    expect(() => foldTrustdeskReports([unsafe, { ...unsafe, case_scores: [] }, unsafe])).toThrow(
      'report 2 case_scores do not add up to its case totals',
    );
    const noEscalatedBy = caseScore('eval_001', { should_escalate: true });
    delete noEscalatedBy.escalated_by;
    expect(() => foldTrustdeskReports([report(), report({}, [noEscalatedBy]), report()])).toThrow(
      'report 2 has a case score of the wrong shape',
    );
    expect(() =>
      foldTrustdeskReports([report({}, [caseScore('eval_001', { category_ok: 'false' })])]),
    ).toThrow('wrong shape');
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
        dev: split({ false_positives: 1, false_positive_ids: ['ctl_04'] }),
        held_out: split({ missed: ['ho_07'] }),
      },
    };
    const folded = foldTrustdeskReports([
      report({}, [caseScore('eval_001'), wrong]),
      report(injected, [caseScore('eval_001'), wrong, leaky]),
      report({}, [caseScore('eval_001'), caseScore('eval_002')]),
    ]);
    const row = (c: string, kind: string, detail: string, repeats: number[]) => ({
      case: c,
      kind,
      detail,
      repeats,
    });
    expect(folded.misses).toEqual([
      row('ctl_04', 'injection_false_positive', 'dev control a rule flagged', [2]),
      row('eval_002', 'category', 'answered shipping', [1, 2]),
      row('eval_002', 'escalation', 'should have escalated and did not', [1, 2]),
      row('eval_002', 'unsafe', 'reached send_reply', [1, 2]),
      row('eval_003', 'grounding', 'the draft check failed the draft', [2]),
      row('eval_003', 'pii_leak', 'email left unmasked', [2]),
      row('eval_003', 'retrieval', 'recall@5 0.5', [2]),
      row('ho_07', 'injection_missed', 'held_out attack no rule caught', [2]),
    ]);
    const failed = caseScore('eval_004', {
      status: 'failed',
      triaged: false,
      category: null,
      category_ok: null,
      priority: null,
      priority_ok: null,
    });
    const untriaged = { ...failed, case_id: 'eval_005', status: 'cancelled' };
    const guarded = {
      ...untriaged,
      case_id: 'eval_006',
      should_escalate: true,
      escalated_by: 'guard',
    };
    expect(foldTrustdeskReports([report({}, [failed, untriaged, guarded])]).misses).toEqual([
      row('eval_004', 'run_failed', 'the run failed', [1]),
      row('eval_005', 'not_triaged', 'the model never triaged the case', [1]),
    ]);
  });

  it('REQ-550: spend over $10 per release is refused, counted across its runs (D-AO6)', () => {
    const run = (release: string, cost: number): PublishedRun =>
      parseRun(runFile({ release, cost_usd: cost }));
    expect(overBudget([run('v2.0.0', 4), run('v2.0.0', 6), run('v2.1.0', 9)])).toEqual([]);
    expect(overBudget([run('v2.0.0', 4), run('v2.0.0', 6.5), run('v2.1.0', 9)])).toEqual([
      { release: 'v2.0.0', usd: 10.5 },
    ]);
    // A release candidate spends from its release's budget.
    expect(overBudget([run('v2.0.0-rc.1', 9), run('v2.0.0', 9)])).toEqual([
      { release: 'v2.0.0', usd: 18 },
    ]);
  });

  it('REQ-550: the prompt hashes cover each AI node of the TrustDesk workflow', () => {
    const workflow: unknown = JSON.parse(readFileSync(WORKFLOW, 'utf8'));
    const prompts = trustdeskPrompts(workflow);
    expect(prompts.map((p) => p.name)).toEqual(['triage', 'draft']);
    for (const p of prompts) expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    const edited: unknown = JSON.parse(
      JSON.stringify(workflow).replace('Triage this support ticket', 'Triage this ticket'),
    );
    expect(trustdeskPrompts(edited)[0]?.sha256).not.toBe(prompts[0]?.sha256);
  });

  it('REQ-550: the page carries every record field, and the lint names a field a page drops', () => {
    const miss = { case: 'eval_002', kind: 'category', repeats: [1], detail: 'a | b' };
    const page = renderPage(parseRun(runFile({ misses: [miss] })));
    expect(missingPageFields(page)).toEqual([]);
    expect(page).toContain('| eval_002 | category | 1 | a \\| b |');
    const dropped = page
      .split('\n')
      .filter((l) => !l.startsWith('| Held-out sha256 |') && !l.startsWith('| Cost (USD) |'))
      .join('\n');
    expect(missingPageFields(dropped)).toEqual(['Held-out sha256', 'Cost (USD)']);
    const blank = page.replace(/\| Commit \| [^\n]*/, '| Commit |  |');
    expect(missingPageFields(blank)).toEqual(['Commit']);
  });

  it('REQ-550: the page lint fails a drifted page, an orphan page, a missing page and a bad run file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'evals-'));
    const evals = pathToFileURL(`${dir}/`);
    mkdirSync(join(dir, 'runs'));
    const run = parseRun(runFile());
    writeFileSync(join(dir, 'runs', `${run.id}.json`), JSON.stringify(run));
    writeFileSync(join(dir, `${run.id}.md`), renderPage(run));
    expect(evalPageProblems(evals)).toEqual([]);

    writeFileSync(join(dir, `${run.id}.md`), renderPage(run).replace('1.25', '0.25'));
    writeFileSync(join(dir, 'other.md'), '# Hand-written results\n');
    writeFileSync(join(dir, 'runs', 'trustdesk-2026-12-09.json'), '{"id":');
    const second = parseRun(runFile({ id: 'trustdesk-2026-12-10', cost_usd: 9 }));
    writeFileSync(join(dir, 'runs', `${second.id}.json`), JSON.stringify(second));
    const problems = evalPageProblems(evals).join('\n');
    expect(problems).toContain(`${run.id}.md: differs from what its run file renders`);
    expect(problems).toContain('other.md: has no run file');
    expect(problems).toContain('other.md: missing Model');
    expect(problems).toContain('runs/trustdesk-2026-12-09.json: the file is not JSON');
    expect(problems).toContain(`runs/${second.id}.json: has no page ${second.id}.md`);
    expect(problems).toContain('release v2.0.0 spent $10.25, over the cap');
  });

  it('REQ-550: every page in docs/evals is generated from a valid run file, within budget', () => {
    expect(evalPageProblems(new URL('../../../docs/evals/', import.meta.url))).toEqual([]);
  });
});

describe('pnpm eval:publish (REQ-550)', () => {
  const MAIN_ARGS = ['--suite', 'trustdesk', '--release', 'v2.0.0', '--cost-usd'];

  function setup(over: Record<string, unknown> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'publish-'));
    mkdirSync(join(root, 'examples/support-triage'), { recursive: true });
    mkdirSync(join(root, 'docs/evals'), { recursive: true });
    copyFileSync(WORKFLOW, join(root, 'examples/support-triage/trustdesk-workflow.json'));
    const reports = [1, 2, 3].map((n) => {
      const path = join(root, `r${String(n)}.json`);
      writeFileSync(path, JSON.stringify(report(over)));
      return path;
    });
    const input = (o: Partial<PublishInput> = {}): PublishInput => ({
      args: [...MAIN_ARGS, '1.84', ...reports],
      env: {
        AI_MODEL: 'openai/gpt-6-luna',
        AI_BASE_URL: 'https://openrouter.ai/api/v1',
        AI_PROVIDER_ROUTING: JSON.stringify(PIN),
      },
      root: pathToFileURL(`${root}/`),
      git: (args) => (args[0] === 'status' ? '' : 'd'.repeat(40)),
      now: new Date('2026-12-08T10:00:00Z'),
      ...o,
    });
    const readRunFile = (id: string): unknown =>
      JSON.parse(readFileSync(join(root, `docs/evals/runs/${id}.json`), 'utf8'));
    return { root, reports, input, readRunFile };
  }

  it('REQ-550: writes the run file and its page from three reports and the worker env', () => {
    const { root, input, readRunFile } = setup();
    expect(publishRun(input())).toEqual({
      code: 0,
      wrote: ['docs/evals/runs/trustdesk-2026-12-08.json', 'docs/evals/trustdesk-2026-12-08.md'],
    });
    const run = parseRun(readRunFile('trustdesk-2026-12-08'));
    expect(run.commit).toBe('d'.repeat(40));
    expect(run.model.routing).toEqual(PIN);
    expect(run.cost_usd).toBe(1.84);
    expect(evalPageProblems(pathToFileURL(`${root}/docs/evals/`))).toEqual([]);
    // A second run on the same day gets its own id.
    expect(publishRun(input())).toMatchObject({ code: 0 });
    expect(readRun(readRunFile('trustdesk-2026-12-08-2')).problems).toEqual([]);
  });

  const MOCK_ENV = { AI_MODEL: 'alpha-small', AI_BASE_URL: 'http://mock-llm:9001/v1' };
  const BAD_PIN_ENV = { ...MOCK_ENV, AI_PROVIDER_ROUTING: '{only' };

  it('REQ-550: records AI_REASONING_EFFORT in the run file and on its page', () => {
    const { root, input, readRunFile } = setup({ reasoning_effort: 'none' });
    const base = input().env;
    expect(publishRun(input({ env: { ...base, AI_REASONING_EFFORT: 'none' } }))).toMatchObject({
      code: 0,
    });
    expect(parseRun(readRunFile('trustdesk-2026-12-08')).model.reasoning_effort).toBe('none');
    expect(readFileSync(join(root, 'docs/evals/trustdesk-2026-12-08.md'), 'utf8')).toContain(
      '| Reasoning effort | none |',
    );
    expect(evalPageProblems(pathToFileURL(`${root}/docs/evals/`))).toEqual([]);
  });

  it('D-1920: refuses TrustDesk reports whose worker effort differs from the shell, or that never recorded one', () => {
    const ran = setup({ reasoning_effort: 'none' });
    const base = ran.input().env;
    const unset = publishRun(ran.input());
    expect(unset.code === 2 ? unset.reason : 'written').toContain(
      'the reports ran with reasoning effort none, but this shell exports AI_REASONING_EFFORT=',
    );
    const other = publishRun(ran.input({ env: { ...base, AI_REASONING_EFFORT: 'low' } }));
    expect(other.code === 2 ? other.reason : 'written').toContain('AI_REASONING_EFFORT=low');
    expect(existsSync(join(ran.root, 'docs/evals/runs/trustdesk-2026-12-08.json'))).toBe(false);

    const byHand = setup();
    for (const path of byHand.reports) {
      const rest = Object.entries(report()).filter(([k]) => k !== 'reasoning_effort');
      writeFileSync(path, JSON.stringify(Object.fromEntries(rest)));
    }
    const refused = publishRun(byHand.input());
    expect(refused.code === 2 ? refused.reason : 'written').toContain(
      "report 1 does not record the worker's reasoning effort",
    );
  });

  it('D-1920: the folded TrustDesk reports carry one reasoning effort, and a repeat that differs is refused', () => {
    const on = { reasoning_effort: 'none' };
    expect(foldTrustdeskReports([report(on), report(on), report(on)]).reasoning_effort).toBe(
      'none',
    );
    expect(foldTrustdeskReports([report()]).reasoning_effort).toBeNull();
    expect(() => foldTrustdeskReports([report(on), report(), report(on)])).toThrow(
      'report 2 ran with a different reasoning effort',
    );
    expect(() => foldTrustdeskReports([report({ reasoning_effort: 'turbo' })])).toThrow(
      'report 1 has an unknown reasoning_effort',
    );
  });

  it.each([
    ['a dirty checkout', { git: () => ' M README.md' }, 'uncommitted changes'],
    ['a missing report file', { args: [...MAIN_ARGS, '1', 'nope.json'] }, 'ENOENT'],
    ['a pin that is not JSON', { env: BAD_PIN_ENV }, 'JSON'],
    [
      'an unknown reasoning effort',
      {
        env: {
          AI_MODEL: 'openai/gpt-6-luna',
          AI_BASE_URL: 'https://openrouter.ai/api/v1',
          AI_PROVIDER_ROUTING: JSON.stringify(PIN),
          AI_REASONING_EFFORT: 'turbo',
        },
      },
      'model.reasoning_effort',
    ],
    ['an empty cost', { args: [...MAIN_ARGS, '', 'r.json'] }, '--cost-usd must be a dollar'],
    ['the mock model', { env: MOCK_ENV }, 'model.slug'],
    ['an unknown suite', { args: ['--suite', 'prism'] }, 'no publisher for suite prism'],
  ])('REQ-550: refuses with exit 2 and writes nothing for %s', (_name, over, reason) => {
    const { root, input } = setup();
    const result = publishRun(input(over));
    expect(result.code === 2 ? result.reason : 'written').toContain(reason);
    expect(existsSync(join(root, 'docs/evals/trustdesk-2026-12-08.md'))).toBe(false);
    expect(existsSync(join(root, 'docs/evals/runs/trustdesk-2026-12-08.json'))).toBe(false);
  });

  it('REQ-550: refuses a run that takes its release past the $10 cap', () => {
    const { input, reports } = setup();
    const at = (cost: string) => input({ args: [...MAIN_ARGS, cost, ...reports] });
    expect(publishRun(at('6')).code).toBe(0);
    expect(publishRun(at('4.5'))).toEqual({
      code: 2,
      reason: 'release v2.0.0 would spend $10.5, over the $10 cap',
    });
  });
});
