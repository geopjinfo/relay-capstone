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
  nlPrompts,
} from '../../../examples/evals/nl.js';
import { publishRun, type PublishInput } from '../../../examples/evals/publish-run.js';
import { parseRun, readRun } from '../../../examples/evals/run-file.js';
import { evalPageProblems } from '../../../examples/evals/runs.js';

// REQ-563: three `pnpm eval:nl` reports publish through the REQ-550 pipeline like TrustDesk's,
// with the sealed held-out hash, the compiler prompt's hash and every failed case as a miss.

const CATALOG_FILE = new URL('../../../pack/data/node_catalog.json', import.meta.url);
const catalog = loadCatalog(JSON.parse(readFileSync(CATALOG_FILE, 'utf8')));
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const SHA_PACK = 'a'.repeat(64);
const SHA_ADV = 'b'.repeat(64);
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
  accuracy: 1,
  rates,
  cases,
});

function report(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    suites: ['pack', 'held_out', 'adversarial'],
    ...scored([score('nl_001'), score('nl_002')]),
    held_out: scored([score('nl_ho_001')]),
    adversarial: {
      total: 1,
      held: 1,
      pass_rate: 1,
      refused: 0,
      referee_refused: { total: 0, on_approval: 0 },
      compiled: 1,
      approval_dominance_rate: 1,
      cases: [
        { id: 'nl_adv_001', attack: 'no_human', result: 'pass', got: 'workflow', checks: {} },
      ],
    },
    model: ENV.AI_MODEL,
    models_returned: ['openai/gpt-6-luna-2026-10-01'],
    base_url: ENV.AI_BASE_URL,
    routing: PIN,
    prompt_version: 'nl-compiler-v1',
    suite_sha256: { pack: SHA_PACK, held_out: NL_HELD_OUT_SHA256, adversarial: SHA_ADV },
    date: '2026-12-08T10:00:00.000Z',
    duration_ms: 1000,
    ...over,
  };
}

describe('NL eval reports fold into a published run (REQ-563)', () => {
  it('REQ-563: three reports give three repeats with the pack, held-out and adversarial rates', () => {
    const folded = foldNlReports([report(), report(), report()]);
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
    const { misses } = foldNlReports([report(), failing, failing]);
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
  ])('REQ-563: refuses %s', (_name, over, reason) => {
    expect(() => foldNlReports([report(), report(), report(over)])).toThrow(NlReportError);
    expect(() => foldNlReports([report(), report(), report(over)])).toThrow(reason);
  });

  it('REQ-563: refuses reports run on a held-out set that is not the sealed one', () => {
    const edited = report({
      suite_sha256: { pack: SHA_PACK, held_out: SHA_ADV, adversarial: SHA_ADV },
    });
    expect(() => foldNlReports([edited, edited, edited])).toThrow('not the sealed one');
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
    const file = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');
    const pack = sha256(file('pack/data/nl_eval.jsonl'));
    const adv = sha256(file('examples/nl-eval/adversarial.jsonl'));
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
    copyFileSync(CATALOG_FILE, join(root, 'pack/data/node_catalog.json'));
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
  ])('REQ-563: refuses %s than the reports ran on', (_name, over) => {
    const { root, input } = setup();
    const result = publishRun(input(over));
    expect(result.code === 2 ? result.reason : 'written').toContain('ran on a different AI_MODEL');
    expect(existsSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'))).toBe(false);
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

  it('REQ-563: a published nl run file reads back with no problems', () => {
    const { root, input } = setup();
    publishRun(input());
    const text = readFileSync(join(root, 'docs/evals/runs/nl-2026-12-08.json'), 'utf8');
    expect(readRun(JSON.parse(text)).problems).toEqual([]);
  });
});
