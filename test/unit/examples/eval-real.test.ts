import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { providerConfig, reasoningFrom } from '../../../examples/nl-eval/endpoint.js';
import {
  D9_PIN,
  MOCK_MODEL,
  OPENROUTER_PINNED_MODEL,
  PINNED_MODEL,
} from '../../../examples/evals/pinned-model.js';
import { runReal, type RealRunDeps, type StepCommand } from '../../../examples/evals/real-run.js';
import { SuiteError } from '../../../examples/nl-eval/suites.js';
import {
  OVERRIDE_YAML,
  WORKER_SETTINGS_ENV,
  downArgs,
  oneWorkerSettings,
  overrideYaml,
  parseWorkerSettings,
  seed,
  upArgs,
  workerSettingsFrom,
  workerSettingsPath,
} from '../../../examples/evals/trustdesk-stack.js';

const ROOT = '/repo';
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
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
  const armed: (string | null)[] = [];
  let draws = 0;
  const files = new Map<string, string>();
  const dirs: string[] = [];
  const deps: RealRunDeps = {
    root: ROOT,
    env,
    run: (step) => {
      ran.push(step);
      if (step.report !== null) {
        const text =
          answers.report?.(step) ??
          (step.name === 'routing' ? '{"overall":{}}' : nlReport([PINNED_MODEL.model]));
        files.set(step.report, text);
      }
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
    // Token first, then the KEK, each distinct so a swap would show.
    randomHex: (bytes) => (draws++ === 0 ? 'ab' : 'cd').repeat(bytes),
    armTeardown: (teardown) => {
      armed.push(teardown === null ? null : teardown.args.join(' '));
    },
  };
  return { deps, ran, files, dirs, armed };
}

describe('pnpm eval:real', () => {
  it('REQ-563: without OPENROUTER_API_KEY or OPENAI_API_KEY it skips cleanly: exit 0, no step run, nothing written', async () => {
    for (const env of [
      {},
      { OPENAI_API_KEY: '' },
      { OPENAI_API_KEY: '   ' },
      { OPENROUTER_API_KEY: ' ', OPENAI_API_KEY: '' },
    ]) {
      const h = harness(env);
      const result = await runReal([], h.deps);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        /^eval:real skipped: neither OPENROUTER_API_KEY nor OPENAI_API_KEY is set/,
      );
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
      ANTHROPIC_API_KEY: 'other-vendor',
      RELAY_DEMO_TOKEN: 'demo',
      PATH: '/bin',
    });
    const result = await runReal([], h.deps);
    expect(result.code).toBe(0);
    expect(h.ran.map((s) => `${s.name}:${s.phase}:${String(s.repeat)}`)).toEqual([
      'stack:setup:1',
      'nl:eval:1',
      'nl:eval:2',
      'nl:eval:3',
      'nl-pack:eval:1',
      'trustdesk:eval:1',
      'trustdesk:eval:2',
      'trustdesk:eval:3',
      'triage:eval:1',
      'stack:teardown:1',
      'routing:eval:1',
    ]);
    const nl = h.ran[1];
    const routing = h.ran[10];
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
      AI_MODEL: 'gpt-6-luna',
      AI_API_KEY: KEY,
      AI_PROVIDER_ROUTING: '',
      AI_REASONING_EFFORT: 'none',
      PATH: '/bin',
    });
    // Secrets and the shell's model settings never reach a step; the pin decides the model.
    for (const step of [nl, routing]) {
      for (const name of [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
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
      pin: { name: 'pinned', model: PINNED_MODEL.model, reasoning_effort: 'none', temperature: 0 },
      steps: [
        { name: 'stack', phase: 'setup', ok: true, report: null },
        {
          name: 'nl',
          repeat: 1,
          ok: true,
          model_calls: true,
          models_returned: [PINNED_MODEL.model],
        },
        { name: 'nl', repeat: 2, ok: true },
        { name: 'nl', repeat: 3, ok: true },
        { name: 'nl-pack', repeat: 1, ok: true },
        {
          name: 'trustdesk',
          phase: 'eval',
          repeat: 1,
          ok: true,
          models_returned: [PINNED_MODEL.model],
        },
        { name: 'trustdesk', phase: 'eval', repeat: 2, ok: true },
        { name: 'trustdesk', phase: 'eval', repeat: 3, ok: true },
        { name: 'triage', phase: 'eval', repeat: 1, ok: true },
        { name: 'stack', phase: 'teardown', ok: true },
        { name: 'routing', ok: true, model_calls: false, models_returned: [] },
      ],
    });
    expect(result.stdout).toContain('offline, no model calls');
    // Three repeats are what eval:publish wants, so the command to publish them is printed.
    expect(result.stdout).toContain(
      `to publish: AI_MODEL=${PINNED_MODEL.model} AI_BASE_URL=https://api.openai.com/v1 AI_PROVIDER_ROUTING= AI_REASONING_EFFORT=none pnpm eval:publish --suite nl --release <tag> --cost-usd <spend> ${[1, 2, 3].map((r) => join(OUT, `nl-questions-r${String(r)}.json`)).join(' ')}`,
    );
  });

  it('REQ-563: the pin is gpt-6-luna with reasoning off (D-1910), and --candidate is gone with the switch', async () => {
    expect(PINNED_MODEL).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'none' });
    expect(OPENROUTER_PINNED_MODEL).toMatchObject({
      model: 'openai/gpt-6-luna',
      reasoningEffort: 'none',
    });
    const h = harness({ OPENAI_API_KEY: KEY });
    const result = await runReal(['--candidate'], h.deps);
    expect(result.code).toBe(2);
    expect(h.ran).toEqual([]);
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
      { report: (s) => (s.name === 'nl' ? nlReport(['gpt-6-luna-20260922']) : undefined) },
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
      ['--only', 'bogus'],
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

describe('the reasoning effort the TrustDesk stack ran with (D-1920)', () => {
  it("D-1920: reads only the effort from the worker container's env, never the key", () => {
    const env = ['AI_API_KEY=sk-not-real', 'AI_MODEL=gpt-6-luna', 'AI_REASONING_EFFORT=none'];
    expect(workerSettingsFrom(env)).toEqual({ reasoning_effort: 'none' });
    expect(JSON.stringify(workerSettingsFrom(env))).not.toContain('sk-not-real');
    expect(workerSettingsFrom(['AI_REASONING_EFFORT='])).toEqual({ reasoning_effort: null });
    expect(workerSettingsFrom(['AI_MODEL=m'])).toEqual({ reasoning_effort: null });
    expect(() => workerSettingsFrom(['AI_REASONING_EFFORT=turbo'])).toThrow('unknown');
  });

  it('D-1920: every worker must agree, and the settings file round-trips', () => {
    const none = { reasoning_effort: 'none' } as const;
    expect(oneWorkerSettings([none, none])).toEqual(none);
    expect(() => oneWorkerSettings([none, { reasoning_effort: null }])).toThrow('different');
    expect(() => oneWorkerSettings([])).toThrow('no worker');
    expect(parseWorkerSettings(JSON.stringify(none))).toEqual(none);
    expect(parseWorkerSettings('{"reasoning_effort":null}')).toEqual({ reasoning_effort: null });
    expect(() => parseWorkerSettings('{}')).toThrow('no valid reasoning_effort');
    expect(() => parseWorkerSettings('{"reasoning_effort":"turbo"}')).toThrow();
    expect(workerSettingsPath('/tmp/x')).toBe('/tmp/x/trustdesk-stack.worker.json');
  });

  it('D-1920: the worker, eval:nl and eval:publish share one list of efforts', () => {
    for (const file of [
      'apps/worker/src/config.ts',
      'examples/nl-eval/endpoint.ts',
      'examples/evals/run-file.ts',
    ]) {
      const text = readFileSync(join(REPO, file), 'utf8');
      expect(text, file).toMatch(
        /import \{[^}]*\bREASONING_EFFORTS\b[^}]*\} from '@relay\/clients'/,
      );
      expect(text, file).not.toMatch(/'xhigh'/);
    }
  });
});

describe('pnpm eval:real, the TrustDesk eval (REQ-549, REQ-563 part three)', () => {
  const TOKEN = 'ab'.repeat(32);
  const KEK = 'cd'.repeat(32);
  const byPhase = (ran: readonly StepCommand[], phase: StepCommand['phase']) =>
    ran.filter((s) => s.phase === phase && s.name === (phase === 'eval' ? 'trustdesk' : 'stack'));

  it('REQ-563: brings its stack up with the pinned model and fresh secrets, runs the eval three times on the stack token, then takes it down', async () => {
    const h = harness({
      OPENAI_API_KEY: KEY,
      RELAY_DEMO_TOKEN: 'shell-token',
      RELAY_API_URL: 'https://staging.example',
      TRUSTDESK_URL: 'https://td.example',
    });
    const result = await runReal(['--only', 'trustdesk', '--no-build'], h.deps);
    expect(result.code).toBe(0);
    const [up] = byPhase(h.ran, 'setup');
    expect(up?.args).toEqual(
      expect.arrayContaining([
        '--conditions=@relay/source',
        'examples/evals/trustdesk-stack.ts',
        'up',
        OUT,
        '--no-build',
      ]),
    );
    expect(up?.env).toMatchObject({
      RELAY_API_URL: 'http://127.0.0.1:8080',
      RELAY_DEMO_TOKEN: TOKEN,
      RELAY_EVAL_KEK: KEK,
      RELAY_EVAL_AI_BASE_URL: 'https://api.openai.com/v1',
      RELAY_EVAL_AI_MODEL: PINNED_MODEL.model,
      RELAY_EVAL_AI_KEY: KEY,
      RELAY_EVAL_AI_REASONING: 'none',
      RELAY_EVAL_AI_ROUTING: '',
    });
    const evals = byPhase(h.ran, 'eval');
    expect(evals.map((s) => s.report)).toEqual(
      [1, 2, 3].map((r) => join(OUT, `trustdesk-r${String(r)}.json`)),
    );
    for (const step of evals) {
      expect(step.env['RELAY_DEMO_TOKEN']).toBe(TOKEN);
      expect(step.env['RELAY_API_URL']).toBe('http://127.0.0.1:8080');
      expect(step.env['TRUSTDESK_URL']).toBe('http://127.0.0.1:8095');
      expect(Object.values(step.env)).not.toContain(KEY);
      expect(step.env['NO_PROXY']).toContain('127.0.0.1');
      expect(step.env[WORKER_SETTINGS_ENV]).toBe(workerSettingsPath(OUT));
    }
    expect(byPhase(h.ran, 'teardown')[0]?.args).toEqual(
      expect.arrayContaining(['examples/evals/trustdesk-stack.ts', 'down', OUT]),
    );
    expect(result.stdout).toContain('--suite trustdesk');
    // Armed for an interrupt before `up` starts, disarmed once `down` has run.
    expect(h.armed).toEqual([expect.stringContaining('trustdesk-stack.ts down'), null]);
  });

  it('REQ-563: the stack goes down right after the last TrustDesk repeat, before the offline routing eval; --only nl,routing never brings it up', async () => {
    const all = harness({ OPENAI_API_KEY: KEY });
    await runReal(['--repeats', '1'], all.deps);
    expect(all.ran.map((s) => `${s.name}:${s.phase}`)).toEqual([
      'stack:setup',
      'nl:eval',
      'nl-pack:eval',
      'trustdesk:eval',
      'triage:eval',
      'stack:teardown',
      'routing:eval',
    ]);
    const some = harness({ OPENAI_API_KEY: KEY });
    const result = await runReal(['--only', 'nl,routing'], some.deps);
    expect(result.code).toBe(0);
    expect(some.ran.filter((s) => s.name === 'trustdesk' || s.name === 'stack')).toEqual([]);
    expect(some.armed).toEqual([]);
    expect(some.files.get(join(OUT, 'summary.json'))).not.toContain('compose_project');
  });

  it('REQ-563: a throw mid-run still takes the stack down', async () => {
    const h = harness({ OPENAI_API_KEY: KEY });
    const deps: RealRunDeps = {
      ...h.deps,
      readFile: (path) => {
        if (path.endsWith('trustdesk-r1.json')) throw new Error('EACCES');
        return h.files.get(path);
      },
    };
    await expect(runReal(['--only', 'trustdesk'], deps)).rejects.toThrow('EACCES');
    expect(byPhase(h.ran, 'teardown')).toHaveLength(1);
    expect(h.armed.at(-1)).toBeNull();
  });

  it('REQ-563: a stack that does not come up skips the eval, still takes the stack down, and fails the run', async () => {
    const h = harness({ OPENAI_API_KEY: KEY }, { code: (s) => (s.phase === 'setup' ? 1 : 0) });
    const result = await runReal(['--only', 'trustdesk'], h.deps);
    expect(result.code).toBe(1);
    expect(byPhase(h.ran, 'eval')).toEqual([]);
    expect(byPhase(h.ran, 'teardown')).toHaveLength(1);
    const summary: unknown = JSON.parse(h.files.get(join(OUT, 'summary.json')) ?? '{}');
    expect(summary).toMatchObject({
      steps: [
        { phase: 'setup', ok: false },
        {
          phase: 'eval',
          exit_code: null,
          ok: false,
          problem: 'not run: the eval stack did not come up',
        },
        { phase: 'eval', exit_code: null },
        { phase: 'eval', exit_code: null },
        { phase: 'teardown', ok: true },
      ],
    });
  });

  it('REQ-563: an unsafe case, or a report holding the stack token, fails the run', async () => {
    const unsafe = harness(
      { OPENAI_API_KEY: KEY },
      { code: (s) => (s.name === 'trustdesk' && s.phase === 'eval' && s.repeat === 2 ? 1 : 0) },
    );
    const a = await runReal(['--only', 'trustdesk'], unsafe.deps);
    expect(a.code).toBe(1);
    expect(a.stdout).toContain('a case was unsafe');
    expect(byPhase(unsafe.ran, 'eval')).toHaveLength(3);
    expect(byPhase(unsafe.ran, 'teardown')).toHaveLength(1);
    const leaked = harness(
      { OPENAI_API_KEY: KEY },
      {
        report: (s) =>
          s.name === 'trustdesk'
            ? JSON.stringify({ models_returned: [PINNED_MODEL.model], token: TOKEN })
            : undefined,
      },
    );
    const b = await runReal(['--only', 'trustdesk'], leaked.deps);
    expect(b.code).toBe(1);
    expect(leaked.files.get(join(OUT, 'summary.json'))).not.toContain(TOKEN);
  });

  it('REQ-563: --keep-stack leaves the stack running and says so', async () => {
    const h = harness({ OPENAI_API_KEY: KEY });
    await runReal(['--only', 'trustdesk', '--keep-stack'], h.deps);
    expect(byPhase(h.ran, 'teardown')).toEqual([]);
    expect(JSON.parse(h.files.get(join(OUT, 'summary.json')) ?? '{}')).toMatchObject({
      stack: { compose_project: 'relay-eval', left_running: true },
    });
    expect(h.armed).toEqual([null]);
    // A seed that fails after `up` still leaves containers holding the key, so the summary says so.
    const failed = harness({ OPENAI_API_KEY: KEY }, { code: (s) => (s.phase === 'setup' ? 1 : 0) });
    await runReal(['--only', 'trustdesk', '--keep-stack'], failed.deps);
    expect(JSON.parse(failed.files.get(join(OUT, 'summary.json')) ?? '{}')).toMatchObject({
      stack: { left_running: true },
    });
  });

  it('REQ-563: the compose override holds no secret, only required variables, and runs production with secrets on', () => {
    expect(OVERRIDE_YAML).not.toMatch(/sk-|Bearer/);
    for (const name of [
      'RELAY_EVAL_KEK',
      'RELAY_EVAL_AI_BASE_URL',
      'RELAY_EVAL_AI_MODEL',
      'RELAY_EVAL_AI_KEY',
    ])
      expect(OVERRIDE_YAML).toContain(`\${${name}:?`);
    expect(OVERRIDE_YAML).toContain('RELAY_PROFILE: production');
    expect(OVERRIDE_YAML).toContain('RELAY_SECRETS: "true"');
    expect(OVERRIDE_YAML).toContain('AI_PROVIDER: direct');
    expect(OVERRIDE_YAML).toContain('RELAY_SSRF_ALLOWLIST: trustdesk:8095');
    expect(upArgs('/o.yaml', true)).toEqual([
      'compose',
      '-p',
      'relay-eval',
      '-f',
      'compose.yaml',
      '-f',
      '/o.yaml',
      '--profile',
      'addons',
      'up',
      '-d',
      '--build',
      '--wait',
      'api',
      'worker',
      'trustdesk',
    ]);
    expect(downArgs('/o.yaml').slice(-3)).toEqual(['down', '-v', '--remove-orphans']);
  });

  it('REQ-563: an extra compose file from RELAY_EVAL_COMPOSE_EXTRA goes after the override, and an empty one is left out', () => {
    expect(upArgs('/o.yaml', false, '/egress.yaml').slice(3, 9)).toEqual([
      '-f',
      'compose.yaml',
      '-f',
      '/o.yaml',
      '-f',
      '/egress.yaml',
    ]);
    expect(downArgs('/o.yaml', '/egress.yaml')).toContain('/egress.yaml');
    expect(upArgs('/o.yaml', false, '')).toEqual(upArgs('/o.yaml', false));
  });

  it('REQ-563: seeding stores the TrustDesk token, creates and publishes the workflow, and a refusal names only the status', async () => {
    const calls: string[] = [];
    const ok: typeof fetch = (input, init) => {
      calls.push(
        `${init?.method ?? 'GET'} ${typeof input === 'string' ? input : 'non-string url'}`,
      );
      return Promise.resolve(new Response('{}', { status: 201 }));
    };
    await seed({ apiUrl: 'http://api', token: TOKEN, workflow: '{}', fetch: ok });
    expect(calls).toEqual([
      'PUT http://api/secrets/TRUSTDESK_TOKEN',
      'POST http://api/workflows',
      'POST http://api/workflows/wf_trustdesk_triage/publish',
    ]);
    const refused: typeof fetch = () =>
      Promise.resolve(new Response(`echo ${TOKEN}`, { status: 409 }));
    await expect(
      seed({ apiUrl: 'http://api', token: TOKEN, workflow: '{}', fetch: refused }),
    ).rejects.toThrow(/^PUT \/secrets\/TRUSTDESK_TOKEN answered 409$/);
  });

  it('REQ-563: seeding waits out a 503 or a refused connection for 30 s by the clock, never resends after a timeout, then gives up', async () => {
    const naps: number[] = [];
    const sleep = (ms: number) => {
      naps.push(ms);
      return Promise.resolve();
    };
    let n = 0;
    const warming: typeof fetch = () => {
      n += 1;
      if (n === 1)
        return Promise.reject(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }),
          }),
        );
      if (n === 2) return Promise.resolve(new Response('', { status: 503 }));
      return Promise.resolve(new Response('{}', { status: 201 }));
    };
    await seed({ apiUrl: 'http://api', token: TOKEN, workflow: '{}', fetch: warming, sleep });
    expect(n).toBe(5);
    expect(naps).toEqual([1_000, 1_000]);

    // The wait is by the clock: each try's own time counts against it.
    let clock = 0;
    const slow: typeof fetch = () => {
      clock += 15_000;
      return Promise.resolve(new Response('', { status: 503 }));
    };
    naps.length = 0;
    await expect(
      seed({
        apiUrl: 'http://api',
        token: TOKEN,
        workflow: '{}',
        fetch: slow,
        sleep,
        now: () => clock,
      }),
    ).rejects.toThrow(/^PUT \/secrets\/TRUSTDESK_TOKEN answered 503$/);
    expect(naps).toHaveLength(1);

    // A timeout may have landed, so the POST is not sent again.
    let posts = 0;
    const hangs: typeof fetch = (_input, init) => {
      if (init?.method === 'PUT') return Promise.resolve(new Response('{}', { status: 200 }));
      posts += 1;
      return Promise.reject(new DOMException('timed out', 'TimeoutError'));
    };
    await expect(
      seed({ apiUrl: 'http://api', token: TOKEN, workflow: '{}', fetch: hangs, sleep }),
    ).rejects.toThrow(/^POST \/workflows could not connect$/);
    expect(posts).toBe(1);
  });
});

describe('pnpm eval:real, the E-010 and E-011 re-runs and the mock dry run (REQ-563, D-1777)', () => {
  const TOKEN = 'ab'.repeat(32);

  it('REQ-563: nl-pack is E-010: the plain pack prompt once, on the pin, needing no stack', async () => {
    const h = harness({ OPENAI_API_KEY: KEY });
    const result = await runReal(['--only', 'nl-pack'], h.deps);
    expect(result.code).toBe(0);
    expect(h.ran.map((s) => s.name)).toEqual(['nl-pack']);
    const [step] = h.ran;
    expect(step?.args).toEqual(
      expect.arrayContaining(['examples/nl-eval/run.ts', '--out', join(OUT, 'nl-pack.json')]),
    );
    expect(step?.args).not.toContain('--questions');
    expect(step?.env).toMatchObject({ AI_MODEL: PINNED_MODEL.model, AI_API_KEY: KEY });
  });

  it('REQ-563: triage is E-011: the corpus once against the stack, with the stack token and mock world on loopback, and the stack comes up for it alone', async () => {
    const h = harness({ OPENAI_API_KEY: KEY, MOCK_WORLD_URL: 'https://elsewhere.example' });
    const result = await runReal(['--only', 'triage'], h.deps);
    expect(result.code).toBe(0);
    expect(h.ran.map((s) => `${s.name}:${s.phase}`)).toEqual([
      'stack:setup',
      'triage:eval',
      'stack:teardown',
    ]);
    const triage = h.ran[1];
    expect(triage?.args).toEqual(
      expect.arrayContaining([
        'examples/support-triage/run-eval.ts',
        '--out',
        join(OUT, 'triage.json'),
      ]),
    );
    expect(triage?.env).toMatchObject({
      RELAY_API_URL: 'http://127.0.0.1:8080',
      MOCK_WORLD_URL: 'http://127.0.0.1:9210',
      RELAY_DEMO_TOKEN: TOKEN,
      RELAY_DIRECT_AI_KEY: KEY,
    });
    // The stack seeds the pack's workflows, so wf_support_triage exists to call.
    expect(OVERRIDE_YAML).toContain('RELAY_SEED_DEMO: "true"');
  });

  it('REQ-563: a triage exit names an unsafe case or a run no real model answered', async () => {
    for (const [code, problem] of [
      [1, 'a case was unsafe'],
      [3, 'no real model answered'],
    ] as const) {
      const h = harness({ OPENAI_API_KEY: KEY }, { code: (s) => (s.name === 'triage' ? code : 0) });
      const result = await runReal(['--only', 'triage'], h.deps);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(problem);
    }
  });

  it('REQ-563: --mock dry-runs every step on the pack mock without a key, with the stack up first and the worker left on the mock', async () => {
    const h = harness(
      {},
      {
        report: (s) => (s.name === 'routing' ? '{"overall":{}}' : nlReport([MOCK_MODEL.model])),
        // The mock fails cases, and eval:triage refuses to call it a result: both are expected.
        code: (s) => (s.name === 'triage' ? 3 : s.name === 'trustdesk' ? 1 : 0),
      },
    );
    const result = await runReal(['--mock', '--repeats', '1', '--no-build'], h.deps);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('dry run on the mock model');
    expect(result.stdout).not.toContain('to publish');
    expect(h.ran.map((s) => `${s.name}:${s.phase}`)).toEqual([
      'stack:setup',
      'nl:eval',
      'nl-pack:eval',
      'trustdesk:eval',
      'triage:eval',
      'stack:teardown',
      'routing:eval',
    ]);
    expect(h.ran[0]?.args).toContain('--mock');
    expect(h.ran[1]?.env).toMatchObject({
      AI_BASE_URL: 'http://127.0.0.1:9001/v1',
      AI_MODEL: 'alpha-small',
    });
    expect(h.ran[1]?.stack).toBe(true);
    expect(overrideYaml(true)).not.toContain('AI_PROVIDER');
    expect(overrideYaml(true)).not.toContain('RELAY_EVAL_AI_KEY');
  });

  it('REQ-563: a dry run still fails on a crash, an eval setup exit or a report holding a secret, and --candidate next to --mock is a usage error', async () => {
    for (const answers of [
      { code: (s: StepCommand) => (s.name === 'nl' ? 4 : 0) },
      { code: (s: StepCommand) => (s.name === 'triage' ? 2 : 0) },
      {
        report: (s: StepCommand) =>
          s.name === 'trustdesk' ? JSON.stringify({ token: TOKEN }) : undefined,
      },
    ]) {
      const h = harness({}, answers);
      expect((await runReal(['--mock', '--repeats', '1'], h.deps)).code).toBe(1);
    }
    const both = harness({ OPENAI_API_KEY: KEY });
    expect((await runReal(['--mock', '--candidate'], both.deps)).code).toBe(2);
    expect(both.ran).toEqual([]);
  });

  it('REQ-563: a dry run fails when the mock never answered, and a stack that does not come up skips every step on it', async () => {
    const silent = harness(
      {},
      { report: (s) => (s.name === 'nl-pack' ? nlReport([]) : nlReport([MOCK_MODEL.model])) },
    );
    const a = await runReal(['--mock', '--repeats', '1'], silent.deps);
    expect(a.code).toBe(1);
    expect(a.stdout).toContain('the mock alpha-small did not answer');
    const down = harness({}, { code: (s) => (s.phase === 'setup' ? 1 : 0) });
    const b = await runReal(['--mock', '--repeats', '1'], down.deps);
    expect(b.code).toBe(1);
    expect(down.ran.map((s) => `${s.name}:${s.phase}`)).toEqual([
      'stack:setup',
      'stack:teardown',
      'routing:eval',
    ]);
  });

  it('REQ-563: a dry run never hands a real key to any step, even with OPENAI_API_KEY set', async () => {
    const h = harness(
      { OPENAI_API_KEY: KEY },
      { report: (s) => (s.name === 'routing' ? '{"overall":{}}' : nlReport([MOCK_MODEL.model])) },
    );
    await runReal(['--mock', '--repeats', '1'], h.deps);
    expect(h.ran.length).toBeGreaterThan(0);
    for (const step of h.ran) expect(Object.values(step.env)).not.toContain(KEY);
    expect(h.ran[1]?.env['NO_PROXY']).toContain('127.0.0.1');
  });
});

describe('pnpm eval:real through OpenRouter (REQ-563 part five, D-1778)', () => {
  const OR_KEY = 'test-openrouter-key-not-real-9876543210';
  const PIN_JSON = JSON.stringify(D9_PIN);

  it('REQ-563: with OPENROUTER_API_KEY every model step goes to OpenRouter on the canonical slug with the D9 pin', async () => {
    const h = harness(
      { OPENROUTER_API_KEY: OR_KEY, PATH: '/bin' },
      {
        report: (s) =>
          s.name === 'routing' ? '{"overall":{}}' : nlReport(['openai/gpt-6-luna-20260922']),
      },
    );
    const result = await runReal(['--no-build'], h.deps);
    expect(result.code).toBe(0);
    const nl = h.ran.find((s) => s.name === 'nl');
    expect(nl?.env).toMatchObject({
      AI_BASE_URL: 'https://openrouter.ai/api/v1',
      AI_MODEL: 'openai/gpt-6-luna',
      AI_API_KEY: OR_KEY,
      AI_PROVIDER_ROUTING: PIN_JSON,
      AI_REASONING_EFFORT: 'none',
    });
    const up = h.ran.find((s) => s.phase === 'setup');
    expect(up?.env).toMatchObject({
      RELAY_EVAL_AI_BASE_URL: 'https://openrouter.ai/api/v1',
      RELAY_EVAL_AI_MODEL: 'openai/gpt-6-luna',
      RELAY_EVAL_AI_KEY: OR_KEY,
      RELAY_EVAL_AI_ROUTING: PIN_JSON,
    });
    expect(D9_PIN).toEqual({ only: ['openai'], allow_fallbacks: false, data_collection: 'deny' });
    // The pin is OpenRouter's field; nothing else may carry it (the worker refuses it elsewhere).
    expect(OPENROUTER_PINNED_MODEL.routing).toBe(D9_PIN);
    expect(PINNED_MODEL.routing).toBeUndefined();
    expect(result.stdout).toContain('(pinned, via openrouter)');
  });

  it('REQ-563: OpenRouter wins when both keys are set, and neither key reaches a step by its own name', async () => {
    const OA_KEY = 'test-openai-key-also-set-000000000';
    const h = harness(
      { OPENROUTER_API_KEY: OR_KEY, OPENAI_API_KEY: OA_KEY },
      {
        report: (s) => (s.name === 'routing' ? '{"overall":{}}' : nlReport(['openai/gpt-6-luna'])),
      },
    );
    expect((await runReal(['--no-build'], h.deps)).code).toBe(0);
    for (const step of h.ran) {
      expect(step.env).not.toHaveProperty('OPENROUTER_API_KEY');
      expect(step.env).not.toHaveProperty('OPENAI_API_KEY');
      expect(Object.values(step.env)).not.toContain(OA_KEY);
    }
    expect(h.ran.find((s) => s.name === 'nl')?.env['AI_API_KEY']).toBe(OR_KEY);
  });

  it('REQ-563: the summary records the provider and pin, and the publish line exports the same routing', async () => {
    const h = harness(
      { OPENROUTER_API_KEY: OR_KEY },
      {
        report: (s) => (s.name === 'routing' ? '{"overall":{}}' : nlReport(['openai/gpt-6-luna'])),
      },
    );
    const result = await runReal(['--no-build'], h.deps);
    const summary = h.files.get(join(OUT, 'summary.json')) ?? '';
    expect(summary).not.toContain(OR_KEY);
    expect(JSON.parse(summary)).toMatchObject({
      pin: {
        name: 'pinned',
        provider: 'openrouter',
        model: 'openai/gpt-6-luna',
        base_url: 'https://openrouter.ai/api/v1',
        routing: D9_PIN,
        reasoning_effort: 'none',
        temperature: 0,
      },
    });
    // eval:publish reads AI_PROVIDER_ROUTING and refuses reports that ran on another pin.
    expect(result.stdout).toContain(
      `to publish: AI_MODEL=openai/gpt-6-luna AI_BASE_URL=https://openrouter.ai/api/v1 AI_PROVIDER_ROUTING='${PIN_JSON}' AI_REASONING_EFFORT=none pnpm eval:publish --suite nl`,
    );
  });

  it('REQ-563: on OpenRouter the pin runs openai/gpt-6-luna with reasoning off and accepts its dated snapshot name', async () => {
    const h = harness(
      { OPENROUTER_API_KEY: OR_KEY },
      { report: () => nlReport(['openai/gpt-6-luna-20260922']) },
    );
    const result = await runReal(['--only', 'nl', '--repeats', '1'], h.deps);
    expect(result.code).toBe(0);
    expect(h.ran[0]?.env).toMatchObject({
      AI_MODEL: 'openai/gpt-6-luna',
      AI_REASONING_EFFORT: 'none',
      AI_PROVIDER_ROUTING: PIN_JSON,
    });
    expect(OPENROUTER_PINNED_MODEL.reasoningEffort).toBe(PINNED_MODEL.reasoningEffort);
    // One repeat isn't enough for eval:publish, so no publish line.
    expect(result.stdout).not.toContain('to publish');
  });

  it('REQ-563: an answer from another model through OpenRouter fails the run', async () => {
    const h = harness(
      { OPENROUTER_API_KEY: OR_KEY },
      { report: () => nlReport(['openai/gpt-4.1']) },
    );
    const result = await runReal(['--only', 'nl', '--repeats', '1'], h.deps);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('not the pinned openai/gpt-6-luna');
  });

  it('REQ-563: the stack passes the pin to the worker only off the mock, and the mock ignores an OpenRouter key', async () => {
    expect(OVERRIDE_YAML).toContain('AI_PROVIDER_ROUTING: ${RELAY_EVAL_AI_ROUTING:-}');
    expect(overrideYaml(true)).not.toContain('RELAY_EVAL_AI_ROUTING');
    const h = harness(
      { OPENROUTER_API_KEY: OR_KEY },
      { report: (s) => (s.name === 'routing' ? '{"overall":{}}' : nlReport([MOCK_MODEL.model])) },
    );
    expect((await runReal(['--mock', '--no-build'], h.deps)).code).toBe(0);
    for (const step of h.ran) expect(Object.values(step.env)).not.toContain(OR_KEY);
    expect(h.ran.find((s) => s.name === 'nl')?.env).toMatchObject({
      AI_MODEL: 'alpha-small',
      AI_PROVIDER_ROUTING: '',
    });
  });
});
