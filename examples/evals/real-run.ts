import { isAbsolute, join, relative, resolve } from 'node:path';
import { answeredBy } from './run-file.js';
import { CANDIDATE_MODEL, PINNED_MODEL, type ModelPin } from './pinned-model.js';

// `pnpm eval:real` (REQ-563 part two, D-1780): every real-model eval in one command, on the pinned
// model, when OPENAI_API_KEY is set; without it, a clean skip that calls nothing.

export const STEP_NAMES = ['nl', 'routing'] as const;
export type StepName = (typeof STEP_NAMES)[number];

export interface StepCommand {
  readonly name: StepName;
  /** 1-based; eval:publish wants three repeats of a model step (REQ-550). */
  readonly repeat: number;
  /** Arguments to `node`, run from the repo root. */
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly report: string;
  /** Whether the step calls the model; the routing eval is offline (E-021). */
  readonly modelCalls: boolean;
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
}

export interface StepResult {
  readonly name: StepName;
  readonly repeat: number;
  readonly exit_code: number;
  readonly report: string;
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
  'usage: pnpm eval:real [--candidate] [--only nl,routing] [--repeats 1-5] [--out-dir <dir outside the repo>]';
/** Three, so the nl reports can go straight to `pnpm eval:publish --suite nl`. */
export const DEFAULT_REPEATS = 3;

interface Options {
  readonly pin: ModelPin;
  readonly only: readonly StepName[];
  readonly outDir: string | null;
  readonly repeats: number;
}

const isStep = (s: string): s is StepName => STEP_NAMES.some((n) => n === s);

function parseArgs(argv: readonly string[]): Options | string {
  let pin = PINNED_MODEL;
  let only: readonly StepName[] = STEP_NAMES;
  let outDir: string | null = null;
  let repeats = DEFAULT_REPEATS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--candidate') pin = CANDIDATE_MODEL;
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
  return { pin, only, outDir, repeats };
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

export function stepCommands(
  pin: ModelPin,
  key: string,
  outDir: string,
  env: RealRunDeps['env'],
  repeats: number = DEFAULT_REPEATS,
): readonly StepCommand[] {
  const base = childEnv(env);
  const nl = (repeat: number): StepCommand => {
    const report = join(outDir, `nl-questions-r${String(repeat)}.json`);
    return {
      name: 'nl',
      repeat,
      args: [
        '--conditions=@relay/source',
        '--import',
        'tsx',
        'examples/nl-eval/run.ts',
        '--questions',
        '--out',
        report,
      ],
      env: {
        ...base,
        AI_BASE_URL: pin.baseUrl,
        AI_MODEL: pin.model,
        AI_API_KEY: key,
        // Called directly at the vendor, so no OpenRouter pin, and reasoning only as pinned.
        AI_PROVIDER_ROUTING: '',
        AI_REASONING_EFFORT: pin.reasoningEffort ?? '',
      },
      report,
      modelCalls: true,
    };
  };
  const routing = join(outDir, 'routing.json');
  return [
    ...Array.from({ length: repeats }, (_, i) => nl(i + 1)),
    // Deterministic and offline (E-021), so once is enough.
    {
      name: 'routing',
      repeat: 1,
      args: ['--import', 'tsx', 'apps/prism-lite/src/eval-routing-main.ts', '--out', routing],
      env: base,
      report: routing,
      modelCalls: false,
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
  code: number,
  text: string | undefined,
  pin: ModelPin,
  key: string,
): StepResult {
  const result = (
    ok: boolean,
    problem: string | null,
    models: readonly string[] = [],
  ): StepResult => ({
    name: step.name,
    repeat: step.repeat,
    exit_code: code,
    report: step.report,
    model_calls: step.modelCalls,
    models_returned: models,
    ok,
    problem,
  });
  if (text === undefined) return result(false, `exited ${String(code)} with no report`);
  // The key was only in the child's environment; a report holding it must never be shared.
  if (key !== '' && text.includes(key)) return result(false, 'the report contains the API key');
  if (code !== 0) return result(false, `exited ${String(code)}`);
  if (!step.modelCalls) return result(true, null);
  const models = modelsIn(text);
  if (models === null || models.length === 0)
    return result(false, 'the report names no model that answered');
  const strays = models.filter((m) => !answeredBy(m, pin.model));
  if (strays.length > 0)
    return result(false, `answered by ${strays.join(', ')}, not the pinned ${pin.model}`, models);
  return result(true, null, models);
}

export async function runReal(argv: readonly string[], deps: RealRunDeps): Promise<RealRunResult> {
  const opts = parseArgs(argv);
  if (typeof opts === 'string')
    return { code: 2, stdout: '', stderr: `eval:real: ${opts}\n${USAGE}\n` };
  const key = (deps.env['OPENAI_API_KEY'] ?? '').trim();
  if (key === '') {
    return {
      code: 0,
      stdout:
        'eval:real skipped: OPENAI_API_KEY is not set, so no model was called and nothing was written.\n',
      stderr: '',
    };
  }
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

  const steps = stepCommands(opts.pin, key, outDir, deps.env, opts.repeats).filter((s) =>
    opts.only.includes(s.name),
  );
  const results: StepResult[] = [];
  for (const step of steps) {
    const code = await deps.run(step);
    results.push(judge(step, code, deps.readFile(step.report), opts.pin, key));
  }
  const status = deps.git(['status', '--porcelain', '--untracked-files=no']);
  const dirty = status === null ? null : status !== '';
  const summary = {
    date: deps.now().toISOString(),
    commit: deps.git(['rev-parse', 'HEAD']) ?? 'unknown',
    dirty,
    pin: {
      name: opts.pin.name,
      model: opts.pin.model,
      base_url: opts.pin.baseUrl,
      reasoning_effort: opts.pin.reasoningEffort ?? null,
      temperature: 0,
    },
    steps: results,
  };
  const summaryPath = join(outDir, 'summary.json');
  deps.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  const lines = results.map(
    (r) =>
      `${r.ok ? 'ok  ' : 'FAIL'} ${(r.model_calls ? `${r.name} r${String(r.repeat)}` : r.name).padEnd(8)} ${r.model_calls ? `models ${r.models_returned.join(', ') || '-'}` : 'offline, no model calls'}${r.problem === null ? '' : ` (${r.problem})`}`,
  );
  const failed = results.some((r) => !r.ok);
  return {
    code: failed ? 1 : 0,
    stdout: [
      `eval:real on ${opts.pin.model} (${opts.pin.name}) at ${summary.commit}${dirty === false ? '' : dirty === null ? ' (git status unknown)' : ' with uncommitted changes'}`,
      ...lines,
      `reports in ${outDir}; summary ${summaryPath}`,
      // eval:publish doesn't record reasoning_effort, so only the pinned run is offered (D-590).
      ...(failed || opts.pin.name !== 'pinned' || !opts.only.includes('nl') || opts.repeats !== 3
        ? []
        : [
            `to publish: AI_MODEL=${opts.pin.model} AI_BASE_URL=${opts.pin.baseUrl} AI_PROVIDER_ROUTING= pnpm eval:publish --suite nl --release <tag> --cost-usd <spend> ${steps
              .filter((s) => s.name === 'nl')
              .map((s) => s.report)
              .join(' ')}`,
          ]),
      '',
    ].join('\n'),
    stderr: '',
  };
}
