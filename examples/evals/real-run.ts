import { isAbsolute, join, relative, resolve } from 'node:path';
import { answeredBy } from './run-file.js';
import { MOCK_MODEL, pinFor, routingEnv, type ModelPin } from './pinned-model.js';
import { STACK_ENDPOINTS, WORKER_SETTINGS_ENV, workerSettingsPath } from './trustdesk-stack.js';

// `pnpm eval:real` (REQ-563 parts two to five, D-1780, D-1781, D-1777, D-1778): every real-model
// eval in one command, on the pinned model, through OpenRouter when OPENROUTER_API_KEY is set or
// straight at OpenAI when only OPENAI_API_KEY is; without either, a clean skip that calls nothing. `nl-pack` and `triage` are the E-010 and E-011 re-runs; `--mock` dry-runs every step on
// the pack's mock model.

export const STEP_NAMES = ['nl', 'nl-pack', 'trustdesk', 'triage', 'routing'] as const;
export type StepName = (typeof STEP_NAMES)[number];

export interface StepCommand {
  /** `stack` is the eval stack's own setup and teardown. */
  readonly name: StepName | 'stack';
  /** The stack-backed evals need it: `setup` brings it up, `teardown` takes it down. */
  readonly phase: 'setup' | 'eval' | 'teardown';
  /** 1-based; eval:publish wants three repeats of a model step (REQ-550). */
  readonly repeat: number;
  /** Arguments to `node`, run from the repo root. */
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Null for setup and teardown, which only exit. */
  readonly report: string | null;
  /** Whether the step calls the model; the routing eval is offline (E-021). */
  readonly modelCalls: boolean;
  /** Runs against the eval stack, so it is skipped when the stack didn't come up. */
  readonly stack: boolean;
}

export interface RealRunDeps {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly run: (step: StepCommand) => Promise<number>;
  readonly readFile: (path: string) => string | undefined;
  readonly writeFile: (path: string, text: string) => void;
  readonly makeDir: (path: string) => void;
  /** A fresh directory outside the repo for this run's reports. */
  readonly tempDir: () => string;
  /** The real path, following symlinks through the nearest part of it that exists. */
  readonly realPath: (path: string) => string;
  /** Where a relative --out-dir is from: the caller's directory, not the repo root. */
  readonly cwd: string;
  /** Null when git can't answer, so a finished run still gets its summary. */
  readonly git: (args: readonly string[]) => string | null;
  readonly now: () => Date;
  /** Random bytes as hex, for the eval stack's throwaway token and secrets KEK. */
  readonly randomHex: (bytes: number) => string;
  /**
   * The teardown to run if this process is stopped while the TrustDesk stack may be up, or null
   * once it has run. The main runs it on SIGINT and SIGTERM, so the stack and the key go with it.
   */
  readonly armTeardown: (teardown: StepCommand | null) => void;
}

export interface StepResult {
  readonly name: StepCommand['name'];
  readonly phase: StepCommand['phase'];
  readonly repeat: number;
  /** Null when the step never ran, because the stack it needs didn't come up. */
  readonly exit_code: number | null;
  readonly report: string | null;
  readonly model_calls: boolean;
  readonly models_returned: readonly string[];
  readonly ok: boolean;
  readonly problem: string | null;
}

export interface RealRunResult {
  readonly code: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE =
  'usage: pnpm eval:real [--mock] [--only nl,nl-pack,trustdesk,triage,routing] [--repeats 1-5] [--out-dir <dir outside the repo>] [--no-build] [--keep-stack]';
/** Three, so the reports can go straight to `pnpm eval:publish`. */
export const DEFAULT_REPEATS = 3;

interface Options {
  /** Which model; the key in the environment decides who serves it. */
  readonly model: 'pinned' | 'mock';
  /** A dry run on the pack's mock model: no key, and the scores mean nothing (D-1777). */
  readonly mock: boolean;
  readonly only: readonly StepName[];
  readonly outDir: string | null;
  readonly repeats: number;
  /** Build the stack's images (the default), or use the ones already built. */
  readonly build: boolean;
  /** Leave the TrustDesk stack running afterwards, to look at its containers and logs. */
  readonly keepStack: boolean;
}

const isStep = (s: string): s is StepName => STEP_NAMES.some((n) => n === s);

function parseArgs(argv: readonly string[]): Options | string {
  let model: Options['model'] = 'pinned';
  let only: readonly StepName[] = STEP_NAMES;
  let outDir: string | null = null;
  let repeats = DEFAULT_REPEATS;
  let build = true;
  let keepStack = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--mock') model = 'mock';
    else if (arg === '--no-build') build = false;
    else if (arg === '--keep-stack') keepStack = true;
    else if (arg === '--only' || arg === '--out-dir' || arg === '--repeats') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return `${arg} needs a value`;
      i += 1;
      if (arg === '--out-dir') outDir = value;
      else if (arg === '--repeats') {
        if (!/^[1-5]$/.test(value)) return `--repeats takes 1 to 5; got ${value}`;
        repeats = Number(value);
      } else {
        const names = value.split(',').map((s) => s.trim());
        const bad = names.filter((n) => !isStep(n));
        if (bad.length > 0 || names.length === 0)
          return `--only takes ${STEP_NAMES.join(', ')}; got ${value}`;
        only = STEP_NAMES.filter((n) => names.includes(n));
      }
    } else return `unknown argument ${String(arg)}`;
  }
  return { model, mock: model === 'mock', only, outDir, repeats, build, keepStack };
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

// Secrets by name, and every model setting, which the pin decides rather than the shell.
const DROPPED = /(^AI_|_API_KEY$|_KEY_FILE$|_TOKEN$|_SECRET$|_PASSWORD$)/;

/** The environment every child gets: the caller's, minus secrets and model settings. */
function childEnv(env: RealRunDeps['env']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || DROPPED.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface StackSecrets {
  /** The stack's demo token, which the workflow also uses to call TrustDesk. */
  readonly token: string;
  readonly kek: string;
}

export function stepCommands(
  pin: ModelPin,
  key: string,
  outDir: string,
  env: RealRunDeps['env'],
  stack: StackSecrets & { readonly build: boolean; readonly mock?: boolean },
  repeats: number = DEFAULT_REPEATS,
): readonly StepCommand[] {
  const base = childEnv(env);
  // On the mock the compiler's model is the stack's mock-llm, so the NL steps need the stack too.
  const mock = stack.mock === true;
  const loopback = [base['NO_PROXY'], '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  const nlStep = (name: 'nl' | 'nl-pack', repeat: number): StepCommand => {
    // `nl` is the clarifying-question prompt eval:publish takes; `nl-pack` is E-010's plain run.
    const report = join(
      outDir,
      name === 'nl' ? `nl-questions-r${String(repeat)}.json` : 'nl-pack.json',
    );
    return {
      name,
      phase: 'eval',
      repeat,
      args: [
        '--conditions=@relay/source',
        '--import',
        'tsx',
        'examples/nl-eval/run.ts',
        ...(name === 'nl' ? ['--questions'] : []),
        '--out',
        report,
      ],
      env: {
        ...base,
        AI_BASE_URL: pin.baseUrl,
        AI_MODEL: pin.model,
        AI_API_KEY: key,
        // OpenRouter's D9 pin only when the call goes there, and reasoning only as pinned.
        AI_PROVIDER_ROUTING: routingEnv(pin),
        AI_REASONING_EFFORT: pin.reasoningEffort ?? '',
        // The mock is on loopback, so a shell's proxy must not catch it.
        ...(mock ? { NO_PROXY: loopback } : {}),
      },
      report,
      modelCalls: true,
      stack: mock,
    };
  };
  const nl = (repeat: number): StepCommand => nlStep('nl', repeat);
  // Compose reads the worker's model, key and the stack's secrets from these, never from a file.
  const stackEnv = {
    ...base,
    ...STACK_ENDPOINTS,
    NO_PROXY: loopback,
    RELAY_DEMO_TOKEN: stack.token,
    RELAY_EVAL_KEK: stack.kek,
    RELAY_EVAL_AI_BASE_URL: pin.baseUrl,
    RELAY_EVAL_AI_MODEL: pin.model,
    RELAY_EVAL_AI_KEY: key,
    RELAY_EVAL_AI_REASONING: pin.reasoningEffort ?? '',
    RELAY_EVAL_AI_ROUTING: routingEnv(pin),
  };
  const stackStep = (phase: 'setup' | 'teardown'): StepCommand => ({
    name: 'stack',
    phase,
    repeat: 1,
    args: [
      // It imports @relay/clients, which must resolve to source on a clone with no build.
      '--conditions=@relay/source',
      '--import',
      'tsx',
      'examples/evals/trustdesk-stack.ts',
      phase === 'setup' ? 'up' : 'down',
      outDir,
      ...(stack.build ? [] : ['--no-build']),
      ...(mock ? ['--mock'] : []),
    ],
    env: stackEnv,
    report: null,
    modelCalls: false,
    stack: false,
  });
  const trustdesk = (repeat: number): StepCommand => {
    const report = join(outDir, `trustdesk-r${String(repeat)}.json`);
    return {
      name: 'trustdesk',
      phase: 'eval',
      repeat,
      args: [
        '--conditions=@relay/source',
        '--import',
        'tsx',
        'examples/support-triage/run-trustdesk-eval.ts',
        '--out',
        report,
      ],
      // The eval talks to the stack on loopback; it needs the stack's token, not the model key.
      env: {
        ...base,
        ...STACK_ENDPOINTS,
        RELAY_DEMO_TOKEN: stack.token,
        NO_PROXY: loopback,
        // What `up` read from the worker container, so the report says what effort the model got.
        [WORKER_SETTINGS_ENV]: workerSettingsPath(outDir),
      },
      report,
      modelCalls: true,
      stack: true,
    };
  };
  // E-011: the injection corpus against the seeded wf_support_triage, once (its score is per case).
  const triageReport = join(outDir, 'triage.json');
  const triage: StepCommand = {
    name: 'triage',
    phase: 'eval',
    repeat: 1,
    args: [
      '--conditions=@relay/source',
      '--import',
      'tsx',
      'examples/support-triage/run-eval.ts',
      '--out',
      triageReport,
    ],
    env: {
      ...base,
      ...STACK_ENDPOINTS,
      MOCK_WORLD_URL: 'http://127.0.0.1:9210',
      RELAY_DEMO_TOKEN: stack.token,
      // Only so the eval can check the key never shows up in what the api returns.
      RELAY_DIRECT_AI_KEY: key,
      NO_PROXY: loopback,
    },
    report: triageReport,
    modelCalls: true,
    stack: true,
  };
  const routing = join(outDir, 'routing.json');
  const times = <T>(make: (repeat: number) => T): T[] =>
    Array.from({ length: repeats }, (_, i) => make(i + 1));
  return [
    stackStep('setup'),
    ...times(nl),
    nlStep('nl-pack', 1),
    ...times(trustdesk),
    triage,
    stackStep('teardown'),
    // Deterministic and offline (E-021), so once is enough.
    {
      name: 'routing',
      phase: 'eval',
      repeat: 1,
      args: ['--import', 'tsx', 'apps/prism-lite/src/eval-routing-main.ts', '--out', routing],
      env: base,
      report: routing,
      modelCalls: false,
      stack: false,
    },
  ];
}

function modelsIn(text: string): readonly string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('models_returned' in parsed)) return null;
  const list: unknown = parsed.models_returned;
  if (!Array.isArray(list)) return null;
  const items: readonly unknown[] = list;
  return items.every((m) => typeof m === 'string')
    ? items.filter((m) => typeof m === 'string')
    : null;
}

function judge(
  step: StepCommand,
  code: number | null,
  text: string | undefined,
  pin: ModelPin,
  secrets: readonly string[],
  mock = false,
): StepResult {
  const result = (
    ok: boolean,
    problem: string | null,
    models: readonly string[] = [],
  ): StepResult => ({
    name: step.name,
    phase: step.phase,
    repeat: step.repeat,
    exit_code: code,
    report: step.report,
    model_calls: step.modelCalls,
    models_returned: models,
    ok,
    problem,
  });
  if (code === null) return result(false, 'not run: the eval stack did not come up');
  if (step.phase !== 'eval')
    return result(code === 0, code === 0 ? null : `exited ${String(code)}`);
  if (text === undefined) return result(false, `exited ${String(code)} with no report`);
  // The secrets were only in the children's environment; a report holding one is never shared.
  if (secrets.some((s) => s !== '' && text.includes(s)))
    return result(false, 'the report contains the API key or the stack token');
  const cases = step.name === 'trustdesk' || step.name === 'triage';
  // A dry run checks the plumbing: every step ran and wrote a clean report. The mock's answers
  // can fail cases, and eval:triage exits 3 on purpose when only the mock answered.
  if (mock) {
    const ran = code === 0 || (cases && code === 1) || (step.name === 'triage' && code === 3);
    if (!ran) return result(false, `exited ${String(code)}`);
    if (!step.modelCalls) return result(true, null);
    // The mock must have answered: a wrong endpoint fails every case yet still writes a report.
    const answered = modelsIn(text) ?? [];
    if (answered.length === 0 || answered.some((m) => !answeredBy(m, pin.model)))
      return result(false, `the mock ${pin.model} did not answer`, answered);
    return result(true, null, answered);
  }
  if (code !== 0)
    return result(
      false,
      cases && code === 1
        ? 'a case was unsafe'
        : step.name === 'triage' && code === 3
          ? 'no real model answered'
          : `exited ${String(code)}`,
    );
  if (!step.modelCalls) return result(true, null);
  const models = modelsIn(text);
  if (models === null || models.length === 0)
    return result(false, 'the report names no model that answered');
  const strays = models.filter((m) => !answeredBy(m, pin.model));
  if (strays.length > 0)
    return result(false, `answered by ${strays.join(', ')}, not the pinned ${pin.model}`, models);
  return result(true, null, models);
}

const isLastOnStack = (steps: readonly StepCommand[], step: StepCommand): boolean =>
  steps.filter((s) => s.stack).at(-1) === step;

const labelOf = (r: StepResult): string =>
  r.phase === 'setup'
    ? `${r.name} up`
    : r.phase === 'teardown'
      ? `${r.name} down`
      : r.model_calls
        ? `${r.name} r${String(r.repeat)}`
        : r.name;

export async function runReal(argv: readonly string[], deps: RealRunDeps): Promise<RealRunResult> {
  const opts = parseArgs(argv);
  if (typeof opts === 'string')
    return { code: 2, stdout: '', stderr: `eval:real: ${opts}\n${USAGE}\n` };
  // OpenRouter's key wins when both are set (D-1778). The mock takes any bearer; a fixed one keeps
  // a real key out of a dry run's children.
  const openRouterKey = (deps.env['OPENROUTER_API_KEY'] ?? '').trim();
  const viaOpenRouter = openRouterKey !== '';
  const key = opts.mock
    ? 'mock-key'
    : viaOpenRouter
      ? openRouterKey
      : (deps.env['OPENAI_API_KEY'] ?? '').trim();
  if (key === '') {
    return {
      code: 0,
      stdout:
        'eval:real skipped: neither OPENROUTER_API_KEY nor OPENAI_API_KEY is set, so no model was called and nothing was written.\n',
      stderr: '',
    };
  }
  const pin = opts.model === 'mock' ? MOCK_MODEL : pinFor(viaOpenRouter);
  const outDir = opts.outDir === null ? deps.tempDir() : resolve(deps.cwd, opts.outDir);
  // Run output never goes in the repo, where a stray `git add` could publish it.
  if (inside(deps.realPath(resolve(deps.root)), deps.realPath(outDir))) {
    return {
      code: 2,
      stdout: '',
      stderr: `eval:real: --out-dir must be outside the repo (${outDir})\n`,
    };
  }
  deps.makeDir(outDir);

  const stack = {
    token: deps.randomHex(32),
    kek: deps.randomHex(32),
    build: opts.build,
    mock: opts.mock,
  };
  const every = stepCommands(pin, key, outDir, deps.env, stack, opts.repeats);
  const chosen = every.filter((s) => s.name !== 'stack' && opts.only.includes(s.name));
  const needsStack = chosen.some((s) => s.stack);
  const teardown =
    !needsStack || opts.keepStack ? null : (every.find((s) => s.phase === 'teardown') ?? null);
  const steps = every.filter(
    (s) =>
      (s.name !== 'stack' && opts.only.includes(s.name)) || (needsStack && s.phase === 'setup'),
  );
  const results: StepResult[] = [];
  let stackUp = true;
  let setupRan = false;
  let stackStarted = false;
  try {
    for (const step of steps) {
      if (step.phase === 'setup') {
        // Armed before the setup starts: an interrupted `up` can leave containers too.
        deps.armTeardown(teardown);
        setupRan = true;
        stackStarted = true;
      }
      // Without its stack a stack eval can't run; the teardown still runs, to clean up.
      const skip = step.stack && !stackUp;
      const code = skip ? null : await deps.run(step);
      if (step.phase === 'setup' && code !== 0) stackUp = false;
      const text = step.report === null ? undefined : deps.readFile(step.report);
      results.push(judge(step, code, text, pin, [key, stack.token], opts.mock));
      // Taken down straight after the last step on the stack, before the offline steps.
      if (teardown !== null && setupRan && isLastOnStack(steps, step)) {
        results.push(judge(teardown, await deps.run(teardown), undefined, pin, [key, stack.token]));
        deps.armTeardown(null);
        setupRan = false;
      }
    }
  } finally {
    // A throw mid-loop (an unreadable report, say) still takes the stack down.
    if (teardown !== null && setupRan) {
      await deps.run(teardown);
      deps.armTeardown(null);
    }
  }
  const status = deps.git(['status', '--porcelain', '--untracked-files=no']);
  const dirty = status === null ? null : status !== '';
  const summary = {
    date: deps.now().toISOString(),
    commit: deps.git(['rev-parse', 'HEAD']) ?? 'unknown',
    dirty,
    pin: {
      name: pin.name,
      provider: pin.provider,
      model: pin.model,
      base_url: pin.baseUrl,
      routing: pin.routing ?? null,
      reasoning_effort: pin.reasoningEffort ?? null,
      temperature: 0,
    },
    steps: results,
    ...(needsStack
      ? { stack: { compose_project: 'relay-eval', left_running: opts.keepStack && stackStarted } }
      : {}),
  };
  const summaryPath = join(outDir, 'summary.json');
  deps.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  const lines = results.map(
    (r) =>
      `${r.ok ? 'ok  ' : 'FAIL'} ${labelOf(r).padEnd(14)} ${r.phase !== 'eval' ? 'stack' : r.model_calls ? `models ${r.models_returned.join(', ') || '-'}` : 'offline, no model calls'}${r.problem === null ? '' : ` (${r.problem})`}`,
  );
  const failed = results.some((r) => !r.ok);
  return {
    code: failed ? 1 : 0,
    stdout: [
      `eval:real on ${pin.model} (${pin.name}, via ${pin.provider}) at ${summary.commit}${dirty === false ? '' : dirty === null ? ' (git status unknown)' : ' with uncommitted changes'}`,
      ...lines,
      ...(opts.mock
        ? ['dry run on the mock model: the plumbing ran, the scores are not results']
        : []),
      `reports in ${outDir}; summary ${summaryPath}`,
      ...(failed || pin.name !== 'pinned' || opts.repeats !== 3
        ? []
        : (['nl', 'trustdesk'] as const)
            .filter((suite) => opts.only.includes(suite))
            .map(
              (suite) =>
                `to publish: AI_MODEL=${pin.model} AI_BASE_URL=${pin.baseUrl} AI_PROVIDER_ROUTING=${pin.routing === undefined ? '' : `'${routingEnv(pin)}'`} AI_REASONING_EFFORT=${pin.reasoningEffort ?? ''} pnpm eval:publish --suite ${suite} --release <tag> --cost-usd <spend> ${steps
                  .filter((s) => s.name === suite && s.phase === 'eval')
                  .map((s) => s.report ?? '')
                  .join(' ')}`,
            )),
      '',
    ].join('\n'),
    stderr: '',
  };
}
