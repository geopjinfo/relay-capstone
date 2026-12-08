import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { providerConfig, reasoningFrom } from '../../../examples/nl-eval/endpoint.js';
import { CANDIDATE_MODEL, PINNED_MODEL } from '../../../examples/evals/pinned-model.js';
import { runReal, type RealRunDeps, type StepCommand } from '../../../examples/evals/real-run.js';
import { SuiteError } from '../../../examples/nl-eval/suites.js';

const ROOT = '/repo';
const OUT = '/tmp/relay-eval-real-x';
const KEY = 'test-openai-key-not-real-0123456789';

const nlReport = (models: readonly string[]) =>
  JSON.stringify({ models_returned: models, model: PINNED_MODEL.model });

function harness(
  env: Record<string, string | undefined>,
  answers: {
    code?: (step: StepCommand) => number;
    report?: (step: StepCommand) => string | undefined;
  } = {},
) {
  const ran: StepCommand[] = [];
  const files = new Map<string, string>();
  const dirs: string[] = [];
  const deps: RealRunDeps = {
    root: ROOT,
    env,
    run: (step) => {
      ran.push(step);
      const text =
        answers.report?.(step) ??
        (step.name === 'nl' ? nlReport([PINNED_MODEL.model]) : '{"overall":{}}');
      files.set(step.report, text);
      return Promise.resolve(answers.code?.(step) ?? 0);
    },
    readFile: (path) => files.get(path),
    writeFile: (path, text) => {
      files.set(path, text);
    },
    makeDir: (path) => {
      dirs.push(path);
    },
    tempDir: () => OUT,
    // `/tmp/link` stands for a symlink into the repo.
    realPath: (path) => path.replace(/^\/tmp\/link/, `${ROOT}/docs`),
    cwd: '/home/me',
    git: (args) => (args[0] === 'rev-parse' ? 'abc123' : ''),
    now: () => new Date('2026-12-08T12:00:00Z'),
  };
  return { deps, ran, files, dirs };
}

describe('pnpm eval:real', () => {
  it('REQ-563: without OPENAI_API_KEY it skips cleanly: exit 0, no step run, nothing written', async () => {
    for (const env of [{}, { OPENAI_API_KEY: '' }, { OPENAI_API_KEY: '   ' }]) {
      const h = harness(env);
      const result = await runReal([], h.deps);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^eval:real skipped: OPENAI_API_KEY is not set/);
      expect(h.ran).toEqual([]);
      expect(h.files.size).toBe(0);
      expect(h.dirs).toEqual([]);
    }
  });

  it('REQ-563: with the key it runs eval:nl with the question prompt on the pinned snapshot, then the offline routing eval', async () => {
    const h = harness({
      OPENAI_API_KEY: KEY,
      AI_API_KEY: 'stale',
      AI_MAX_TOKENS: '10',
      OPENROUTER_API_KEY: 'other-vendor',
      RELAY_DEMO_TOKEN: 'demo',
      PATH: '/bin',
    });
    const result = await runReal([], h.deps);
    expect(result.code).toBe(0);
    expect(h.ran.map((s) => `${s.name}${String(s.repeat)}`)).toEqual([
      'nl1',
      'nl2',
      'nl3',
      'routing1',
    ]);
    const [nl, , , routing] = h.ran;
    expect(nl?.args).toEqual(
      expect.arrayContaining([
        'examples/nl-eval/run.ts',
        '--questions',
        '--out',
        join(OUT, 'nl-questions-r1.json'),
      ]),
    );
    expect(nl?.env).toMatchObject({
      AI_BASE_URL: 'https://api.openai.com/v1',
      AI_MODEL: 'gpt-4.1-mini-2025-04-14',
      AI_API_KEY: KEY,
      AI_PROVIDER_ROUTING: '',
      AI_REASONING_EFFORT: '',
      PATH: '/bin',
    });
    // Secrets and the shell's model settings never reach a step; the pin decides the model.
    for (const step of [nl, routing]) {
      for (const name of [
        'OPENAI_API_KEY',
        'OPENROUTER_API_KEY',
        'RELAY_DEMO_TOKEN',
        'AI_MAX_TOKENS',
      ])
        expect(step?.env).not.toHaveProperty(name);
    }
    // The offline step never sees a key.
    expect(routing?.args).toEqual(
      expect.arrayContaining([
        'apps/prism-lite/src/eval-routing-main.ts',
        '--out',
        join(OUT, 'routing.json'),
      ]),
    );
    expect(Object.values(routing?.env ?? {})).not.toContain(KEY);
    expect(routing?.env).not.toHaveProperty('AI_API_KEY');
    expect(routing?.modelCalls).toBe(false);
  });

  it('REQ-563: the summary records the pin, commit and each step, and never the key', async () => {
    const h = harness({ OPENAI_API_KEY: KEY });
    const result = await runReal([], h.deps);
    const summary = h.files.get(join(OUT, 'summary.json')) ?? '';
    expect(summary).not.toContain(KEY);
    expect(JSON.parse(summary)).toMatchObject({
      date: '2026-12-08T12:00:00.000Z',
      commit: 'abc123',
      dirty: false,
      pin: { name: 'pinned', model: PINNED_MODEL.model, reasoning_effort: null, temperature: 0 },
      steps: [
        {
          name: 'nl',
          repeat: 1,
          ok: true,
          model_calls: true,
          models_returned: [PINNED_MODEL.model],
        },
        { name: 'nl', repeat: 2, ok: true },
        { name: 'nl', repeat: 3, ok: true },
        { name: 'routing', ok: true, model_calls: false, models_returned: [] },
      ],
    });
    expect(result.stdout).toContain('offline, no model calls');
    // Three repeats are what eval:publish wants, so the command to publish them is printed.
    expect(result.stdout).toContain(
      `to publish: AI_MODEL=${PINNED_MODEL.model} AI_BASE_URL=https://api.openai.com/v1 AI_PROVIDER_ROUTING= pnpm eval:publish --suite nl --release <tag> --cost-usd <spend> ${[1, 2, 3].map((r) => join(OUT, `nl-questions-r${String(r)}.json`)).join(' ')}`,
    );
  });

  it('REQ-563: --candidate runs gpt-6-luna with reasoning off, as D-590 needs before the switch', async () => {
    const h = harness(
      { OPENAI_API_KEY: KEY },
      { report: (s) => (s.name === 'nl' ? nlReport(['gpt-6-luna']) : undefined) },
    );
    const result = await runReal(['--candidate', '--only', 'nl', '--repeats', '1'], h.deps);
    expect(result.code).toBe(0);
    expect(h.ran.map((s) => s.name)).toEqual(['nl']);
    // eval:publish can't record reasoning_effort yet, so a candidate run isn't offered for it.
    expect(result.stdout).not.toContain('to publish');
    const full = harness(
      { OPENAI_API_KEY: KEY },
      { report: (s) => (s.name === 'nl' ? nlReport(['gpt-6-luna']) : undefined) },
    );
    expect((await runReal(['--candidate'], full.deps)).stdout).not.toContain('to publish');
    expect(h.ran[0]?.env).toMatchObject({ AI_MODEL: 'gpt-6-luna', AI_REASONING_EFFORT: 'none' });
    expect(CANDIDATE_MODEL.reasoningEffort).toBe('none');
  });

  it('REQ-563: a run answered by another model, a failed step or a report holding the key fails with exit 1', async () => {
    const cases: Parameters<typeof harness>[1][] = [
      { report: (s) => (s.name === 'nl' ? nlReport(['gpt-4.1-2025-04-14']) : undefined) },
      { report: (s) => (s.name === 'nl' ? nlReport([]) : undefined) },
      { code: (s) => (s.name === 'routing' ? 1 : 0) },
      {
        report: (s) =>
          s.name === 'nl'
            ? JSON.stringify({ models_returned: [PINNED_MODEL.model], base_url: KEY })
            : undefined,
      },
    ];
    for (const answers of cases) {
      const h = harness({ OPENAI_API_KEY: KEY }, answers);
      const result = await runReal([], h.deps);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain('FAIL');
      expect(h.files.get(join(OUT, 'summary.json'))).not.toContain(KEY);
    }
  });

  it('REQ-563: a dated answer from the pinned model passes; reports go outside the repo only', async () => {
    const ok = harness(
      { OPENAI_API_KEY: KEY },
      { report: (s) => (s.name === 'nl' ? nlReport(['gpt-4.1-mini-2025-04-14']) : undefined) },
    );
    expect((await runReal(['--out-dir', '/tmp/elsewhere'], ok.deps)).code).toBe(0);
    expect(ok.dirs).toEqual(['/tmp/elsewhere']);
    for (const dir of [ROOT, `${ROOT}/docs/evals`, '/tmp/link/run', '../../repo/x']) {
      const h = harness({ OPENAI_API_KEY: KEY });
      const result = await runReal(['--out-dir', dir], h.deps);
      expect(result.code).toBe(2);
      expect(h.ran).toEqual([]);
    }
  });

  it('REQ-563: a bad flag is a usage error before anything runs', async () => {
    for (const argv of [
      ['--only', 'trustdesk'],
      ['--only'],
      ['--model', 'x'],
      ['--out-dir'],
      ['--repeats', '0'],
      ['--repeats', '6'],
    ]) {
      const h = harness({ OPENAI_API_KEY: KEY });
      const result = await runReal(argv, h.deps);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/^eval:real: /);
      expect(h.ran).toEqual([]);
    }
  });

  it('REQ-563: eval:nl sends reasoning_effort only when AI_REASONING_EFFORT is set to a known value', () => {
    expect(reasoningFrom({})).toBeNull();
    expect(reasoningFrom({ AI_REASONING_EFFORT: ' ' })).toBeNull();
    expect(reasoningFrom({ AI_REASONING_EFFORT: 'none' })).toBe('none');
    expect(reasoningFrom({ AI_REASONING_EFFORT: 'max' })).toBe('max');
    expect(() => reasoningFrom({ AI_REASONING_EFFORT: 'extreme' })).toThrow(SuiteError);
    expect(providerConfig('u', 'k', null, 'none')).toMatchObject({ reasoningEffort: 'none' });
    expect(providerConfig('u', 'k', null)).not.toHaveProperty('reasoningEffort');
  });

  it('REQ-563: a git failure after the runs still writes the summary', async () => {
    const h = harness({ OPENAI_API_KEY: KEY });
    const deps: RealRunDeps = { ...h.deps, git: () => null };
    const result = await runReal(['--only', 'routing'], deps);
    expect(result.code).toBe(0);
    expect(JSON.parse(h.files.get(join(OUT, 'summary.json')) ?? '{}')).toMatchObject({
      commit: 'unknown',
      dirty: null,
    });
  });
});
