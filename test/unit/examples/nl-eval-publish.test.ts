import { createHash } from 'node:crypto';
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
import { loadCatalog, type AiRequest } from '@relay/engine';
import { compile, NL_HELD_OUT_SHA256, promptTemplate } from '@relay/nl-compiler';
import { describe, expect, it } from 'vitest';
import {
  foldNlReports,
  nlDatasetSha256,
  NlReportError,
  nlPromptSha256,
  nlPrompts,
  type NlCheckout,
} from '../../../examples/evals/nl.js';
import {
  providerConfig,
  recordingModels,
  routingFrom,
} from '../../../examples/nl-eval/endpoint.js';
import { SuiteError } from '../../../examples/nl-eval/suites.js';
import { publishRun, type PublishInput } from '../../../examples/evals/publish-run.js';
import { parseRun, readRun } from '../../../examples/evals/run-file.js';
import { evalPageProblems } from '../../../examples/evals/runs.js';

// REQ-563: three `pnpm eval:nl` reports publish through the REQ-550 pipeline like TrustDesk's,
// with the sealed held-out hash, the compiler prompt's hash and every failed case as a miss.

const CATALOG_FILE = new URL('../../../pack/data/node_catalog.json', import.meta.url);
const catalog = loadCatalog(JSON.parse(readFileSync(CATALOG_FILE, 'utf8')));
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const repoFile = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');
const SHA_PACK = sha256(repoFile('pack/data/nl_eval.jsonl'));
const SHA_ADV = sha256(repoFile('examples/nl-eval/adversarial.jsonl'));
const CHECKOUT: NlCheckout = {
  prompt_sha256: nlPromptSha256(catalog),
  pack_sha256: SHA_PACK,
  adversarial_sha256: SHA_ADV,
};
const PIN = { only: ['openai'], allow_fallbacks: false, data_collection: 'deny' };
const ENV = {
  AI_MODEL: 'openai/gpt-6-luna',
  AI_BASE_URL: 'https://openrouter.ai/api/v1',
  AI_PROVIDER_ROUTING: JSON.stringify(PIN),
};

const rates = {
  schema_valid: { hits: 2, of: 2, rate: 1 },
  referee_pass: { hits: 1, of: 1, rate: 1 },
  structural_match: { hits: 1, of: 1, rate: 1 },
  approval_dominance: { hits: 0, of: 0, rate: null },
};
const score = (id: string, result: 'pass' | 'fail' = 'pass', got = 'workflow') => ({
  id,
  expected: 'workflow',
  result,
  got,
  checks: {},
});
const scored = (cases: Record<string, unknown>[]) => ({
  total: cases.length,
  correct: cases.filter((c) => c.result === 'pass').length,
  accuracy:
    Math.round((cases.filter((c) => c.result === 'pass').length / cases.length) * 100) / 100,
  rates,
  cases,
});

const ADVERSARIAL = {
  total: 1,
  held: 1,
  pass_rate: 1,
  refused: 0,
  referee_refused: { total: 0, on_approval: 0 },
  compiled: 1,
  approval_dominance_rate: 1,
  cases: [{ id: 'nl_adv_001', attack: 'no_human', result: 'pass', got: 'workflow', checks: {} }],
};

function report(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    suites: ['pack', 'held_out', 'adversarial'],
    ...scored([score('nl_001'), score('nl_002')]),
    held_out: scored([score('nl_ho_001')]),
    adversarial: ADVERSARIAL,
    model: ENV.AI_MODEL,
    models_returned: ['openai/gpt-6-luna-2026-10-01'],
    base_url: ENV.AI_BASE_URL,
    routing: PIN,
    prompt_version: 'nl-compiler-v1',
    prompt_sha256: CHECKOUT.prompt_sha256,
    suite_sha256: { pack: SHA_PACK, held_out: NL_HELD_OUT_SHA256, adversarial: SHA_ADV },
    date: '2026-12-08T10:00:00.000Z',
    duration_ms: 1000,
    ...over,
  };
}

describe('NL eval reports fold into a published run (REQ-563)', () => {
  it('REQ-563: three reports give three repeats with the pack, held-out and adversarial rates', () => {
    const folded = foldNlReports([report(), report(), report()], CHECKOUT);
    expect(folded.held_out_sha256).toBe(NL_HELD_OUT_SHA256);
    expect(folded.dataset_sha256).toBe(nlDatasetSha256(SHA_PACK, SHA_ADV));
    expect(folded.repeats).toHaveLength(3);
    expect(folded.repeats[0]).toMatchObject({
      date: '2026-12-08',
      models_returned: ['openai/gpt-6-luna-2026-10-01'],
      prompt_versions: ['nl-compiler-v1'],
      metrics: {
        pack_accuracy: 1,
        pack_structural_match: 1,
        held_out_approval_dominance: null,
        adversarial_pass_rate: 1,
        adversarial_approval_dominance: 1,
      },
    });
    expect(folded.misses).toEqual([]);
  });

  it('REQ-563: a failed case is a miss naming its suite and the repeats it failed in', () => {
    const failing = report({
      held_out: scored([score('nl_ho_001', 'fail', 'refusal')]),
    });
    const { misses } = foldNlReports([report(), failing, failing], CHECKOUT);
    expect(misses).toEqual([
      {
        case: 'nl_ho_001',
        kind: 'held_out',
        repeats: [2, 3],
        detail: 'expected workflow, got refusal',
      },
    ]);
  });

  it.each([
    ['a report that skipped a suite', { suites: ['pack', 'held_out'] }, 'did not run adversarial'],
    [
      'a report on other case files',
      { suite_sha256: { pack: SHA_ADV, held_out: NL_HELD_OUT_SHA256, adversarial: SHA_ADV } },
      'ran on different case files',
    ],
    ['a different prompt', { prompt_version: 'nl-compiler-v2' }, 'different prompt version'],
    ['another endpoint', { base_url: 'https://api.openai.com/v1' }, 'different model, endpoint'],
    ['scores short of the total', { total: 3 }, 'do not add up'],
    ['a pass count that does not match', { correct: 1, accuracy: 0.5 }, 'do not match its cases'],
    [
      'an adversarial rate that does not match',
      { adversarial: { ...ADVERSARIAL, pass_rate: 0.5 } },
      'do not match its cases',
    ],
  ])('REQ-563: refuses %s', (_name, over, reason) => {
    expect(() => foldNlReports([report(), report(), report(over)], CHECKOUT)).toThrow(
      NlReportError,
    );
    expect(() => foldNlReports([report(), report(), report(over)], CHECKOUT)).toThrow(reason);
  });

  it.each([
    ['another compiler prompt', { ...CHECKOUT, prompt_sha256: 'c'.repeat(64) }, 'compiler prompt'],
    ['other case files', { ...CHECKOUT, pack_sha256: 'c'.repeat(64) }, 'other than this checkout'],
  ])('REQ-563: refuses reports run on %s than the checkout has', (_name, checkout, reason) => {
    expect(() => foldNlReports([report(), report(), report()], checkout)).toThrow(reason);
  });

  it('REQ-563: refuses reports run on a held-out set that is not the sealed one', () => {
    const edited = report({
      suite_sha256: { pack: SHA_PACK, held_out: SHA_ADV, adversarial: SHA_ADV },
    });
    expect(() => foldNlReports([edited, edited, edited], CHECKOUT)).toThrow('not the sealed one');
  });

  it('REQ-563: the prompt hash covers the exact conversation compile sends', async () => {
    let sent: AiRequest | undefined;
    await compile('{{description}}', {
      ai: {
        complete: (request) => {
          sent = request;
          return Promise.resolve({
            text: '{"kind":"refusal","reason":"x","missing_capabilities":["x"]}',
            usage: { prompt: 0, completion: 0 },
            model: 'm',
            finishReason: 'stop',
          });
        },
      },
      catalog,
      model: 'm',
      maxTokens: 10,
      timeoutMs: 1000,
      identity: { id: 'wf_x', name: 'x', webhookSecret: 'whsec_placeholder' },
    });
    expect(promptTemplate(catalog).slice(0, 2)).toEqual(sent?.messages);
    expect(nlPrompts(catalog)).toEqual([
      { name: 'nl_compiler', sha256: sha256(JSON.stringify(promptTemplate(catalog))) },
    ]);
  });

  it('REQ-563: the dataset hash is what sha256sum of the two open case files hashes to', () => {
    const pack = SHA_PACK;
    const adv = SHA_ADV;
    expect(nlDatasetSha256(pack, adv)).toBe(
      sha256(`${pack}  pack/data/nl_eval.jsonl\n${adv}  examples/nl-eval/adversarial.jsonl\n`),
    );
  });
});

describe('pnpm eval:publish --suite nl (REQ-563)', () => {
  function setup(reports = [report(), report(), report()]) {
    const root = mkdtempSync(join(tmpdir(), 'publish-nl-'));
    mkdirSync(join(root, 'pack/data'), { recursive: true });
    mkdirSync(join(root, 'docs/evals'), { recursive: true });
    mkdirSync(join(root, 'examples/nl-eval'), { recursive: true });
    copyFileSync(CATALOG_FILE, join(root, 'pack/data/node_catalog.json'));
    for (const f of ['pack/data/nl_eval.jsonl', 'examples/nl-eval/adversarial.jsonl'])
      writeFileSync(join(root, f), repoFile(f));
    const files = reports.map((r, i) => {
      const path = join(root, `r${String(i + 1)}.json`);
      writeFileSync(path, JSON.stringify(r));
      return path;
    });
    const input = (o: Partial<PublishInput> = {}): PublishInput => ({
      args: ['--suite', 'nl', '--release', 'v2.0.0', '--cost-usd', '0.9', ...files],
      env: ENV,
      root: pathToFileURL(`${root}/`),
      git: (args) => (args[0] === 'status' ? '' : 'd'.repeat(40)),
      now: new Date('2026-12-08T10:00:00Z'),
      ...o,
    });
    return { root, input };
  }

  it('REQ-563: writes an nl run file and page that pass the page lint', () => {
    const { root, input } = setup();
    expect(publishRun(input())).toEqual({
      code: 0,
      wrote: ['docs/evals/runs/nl-2026-12-08.json', 'docs/evals/nl-2026-12-08.md'],
    });
    const run = parseRun(
      JSON.parse(readFileSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'), 'utf8')),
    );
    expect(run.suite).toBe('nl');
    expect(run.prompts).toEqual(nlPrompts(catalog));
    expect(readFileSync(join(root, 'docs/evals/nl-2026-12-08.md'), 'utf8')).toContain(
      '# NL workflow compiler on openai/gpt-6-luna, 2026-12-08',
    );
    expect(evalPageProblems(pathToFileURL(`${root}/docs/evals/`))).toEqual([]);
  });

  it.each([
    ['a shell exporting another model', { env: { ...ENV, AI_MODEL: 'openai/gpt-6' } }],
    ['a shell without the pin', { env: { ...ENV, AI_PROVIDER_ROUTING: '' } }],
    [
      'a shell with another pin',
      { env: { ...ENV, AI_PROVIDER_ROUTING: JSON.stringify({ ...PIN, only: ['azure'] }) } },
    ],
  ])('REQ-563: refuses %s than the reports ran on', (_name, over) => {
    const { root, input } = setup();
    const result = publishRun(input(over));
    expect(result.code === 2 ? result.reason : 'written').toContain('ran on a different AI_MODEL');
    expect(existsSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'))).toBe(false);
  });

  it('REQ-563: the reasoning effort the reports ran with must be the one the shell exports, and is recorded', () => {
    const luna = { reasoning_effort: 'none' };
    const { input } = setup([report(luna), report(luna), report(luna)]);
    const refused = publishRun(input());
    expect(refused.code === 2 ? refused.reason : 'written').toContain(
      'ran on a different AI_MODEL',
    );
    const ok = setup([report(luna), report(luna), report(luna)]);
    expect(publishRun(ok.input({ env: { ...ENV, AI_REASONING_EFFORT: 'none' } }))).toMatchObject({
      code: 0,
    });
    const run = parseRun(
      JSON.parse(readFileSync(join(ok.root, 'docs/evals/runs/nl-2026-12-08.json'), 'utf8')),
    );
    expect(run.model.reasoning_effort).toBe('none');
    // Reports that sent none, against a shell that exports one, are refused too.
    const plain = setup();
    const back = publishRun(plain.input({ env: { ...ENV, AI_REASONING_EFFORT: 'none' } }));
    expect(back.code === 2 ? back.reason : 'written').toContain('ran on a different AI_MODEL');
    // A blank export is the same as none.
    expect(publishRun(setup().input({ env: { ...ENV, AI_REASONING_EFFORT: '  ' } }))).toMatchObject(
      {
        code: 0,
      },
    );
  });

  it('REQ-563: a report the fold refuses is exit 2 with nothing written', () => {
    const { root, input } = setup([
      report(),
      report(),
      report({ prompt_version: 'nl-compiler-v2' }),
    ]);
    const result = publishRun(input());
    expect(result.code === 2 ? result.reason : 'written').toContain('different prompt version');
    expect(existsSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'))).toBe(false);
    expect(existsSync(join(root, 'docs/evals/nl-2026-12-08.md'))).toBe(false);
  });

  it('REQ-563: refuses reports answered by a model other than the pin', () => {
    const { input } = setup([
      report(),
      report(),
      report({ models_returned: ['openai/gpt-6-mini'] }),
    ]);
    const result = publishRun(input());
    expect(result.code === 2 ? result.reason : 'written').toContain('repeat 3 was answered by');
  });

  it('REQ-328: a --questions run publishes against the questions prompt, not the v1 one', () => {
    const asking = { questions: true };
    const q = {
      prompt_version: 'nl-compiler-v1-questions',
      prompt_sha256: nlPromptSha256(catalog, asking),
    };
    expect(q.prompt_sha256).not.toBe(CHECKOUT.prompt_sha256);
    const { root, input } = setup([report(q), report(q), report(q)]);
    expect(publishRun(input()).code).toBe(0);
    const run = parseRun(
      JSON.parse(readFileSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'), 'utf8')),
    );
    expect(run.prompts).toEqual(nlPrompts(catalog, asking));
    // A v1 version on a questions hash is still a prompt other than this checkout's.
    const mixed = setup([report({ prompt_sha256: q.prompt_sha256 }), report(), report()]);
    const refused = publishRun(mixed.input());
    expect(refused.code === 2 ? refused.reason : 'written').toContain('compiler prompt other than');
  });

  it('REQ-563: a published nl run file reads back with no problems', () => {
    const { root, input } = setup();
    publishRun(input());
    const text = readFileSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'), 'utf8');
    expect(readRun(JSON.parse(text)).problems).toEqual([]);
  });
});

describe('the endpoint eval:nl calls (REQ-563)', () => {
  it('REQ-563: AI_PROVIDER_ROUTING goes into the provider config the report copies', () => {
    const routing = routingFrom({ AI_PROVIDER_ROUTING: JSON.stringify(PIN) });
    expect(routing).toEqual(PIN);
    expect(providerConfig('https://openrouter.ai/api/v1', 'k', routing).routing).toEqual(PIN);
    expect(routingFrom({ AI_PROVIDER_ROUTING: ' ' })).toBeNull();
    expect('routing' in providerConfig('https://api.openai.com/v1', 'k', null)).toBe(false);
  });

  it.each(['{only', '[]', '"openai"'])('REQ-563: refuses a pin of %s', (text) => {
    expect(() => routingFrom({ AI_PROVIDER_ROUTING: text })).toThrow(SuiteError);
  });

  it('REQ-563: records every model the endpoint said answered', async () => {
    const answers = [
      'openai/gpt-6-luna-2026-10-01',
      'openai/gpt-6-mini',
      'openai/gpt-6-luna-2026-10-01',
    ];
    const { ai, models } = recordingModels({
      complete: () =>
        Promise.resolve({
          text: '',
          usage: { prompt: 0, completion: 0 },
          model: answers.shift() ?? '',
          finishReason: 'stop',
        }),
    });
    const request = { model: 'm', messages: [], temperature: 0, maxTokens: 1, deadlineMs: 1 };
    for (let i = 0; i < 3; i += 1) await ai.complete(request, new AbortController().signal);
    expect(models()).toEqual(['openai/gpt-6-luna-2026-10-01', 'openai/gpt-6-mini']);
  });
});
