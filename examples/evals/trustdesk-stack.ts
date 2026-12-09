import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REASONING_EFFORTS, type ReasoningEffort } from '@relay/clients';

// `node examples/evals/trustdesk-stack.ts up|down <dir> [--no-build]` (D-1781): the stack
// `pnpm eval:real` runs the TrustDesk eval on. Its own compose project and volumes, though it uses
// the dev stack's host ports and, when building, retags the shared `:local` images; production profile, because the workflow reads its TrustDesk token from the
// secrets store, which graded turns off. Secrets come only from the environment.

export const PROJECT = 'relay-eval';

/** Where the stack listens (compose's host ports). Set on every step, so a shell's own never wins. */
export const STACK_ENDPOINTS = {
  RELAY_API_URL: 'http://127.0.0.1:8080',
  TRUSTDESK_URL: 'http://127.0.0.1:8095',
} as const;

const DIRECT_AI = `      AI_PROVIDER: direct
      AI_BASE_URL: \${RELAY_EVAL_AI_BASE_URL:?set by pnpm eval:real}
      AI_MODEL: \${RELAY_EVAL_AI_MODEL:?set by pnpm eval:real}
      AI_API_KEY: \${RELAY_EVAL_AI_KEY:?set by pnpm eval:real}
      AI_REASONING_EFFORT: \${RELAY_EVAL_AI_REASONING:-}
      AI_PROVIDER_ROUTING: \${RELAY_EVAL_AI_ROUTING:-}
`;

/**
 * The compose override: values are `${...}` from the environment, so the file holds no secret.
 * `mock` keeps the worker on compose's own mock model, for `eval:real --mock` (D-1777). The pack's
 * demo workflows are seeded too, so the triage corpus (E-011) has `wf_support_triage` to call.
 */
export function overrideYaml(mock = false): string {
  return `services:
  migrate:
    environment:
      RELAY_PROFILE: production
      RELAY_SEED_DEMO: "true"
  api:
    environment:
      RELAY_PROFILE: production
      RELAY_DEMO_TOKEN_DISABLED: "false"
      RELAY_SECRETS: "true"
      RELAY_SECRETS_KEK: \${RELAY_EVAL_KEK:?set by pnpm eval:real}
  worker:
    environment:
      RELAY_PROFILE: production
      RELAY_SECRETS: "true"
      RELAY_SECRETS_KEK: \${RELAY_EVAL_KEK:?set by pnpm eval:real}
      RELAY_SSRF_ALLOWLIST: trustdesk:8095
${mock ? '' : DIRECT_AI}`;
}

export const OVERRIDE_YAML = overrideYaml();

/** Every compose call for this stack, from the repo root. */
export function composeArgs(
  overridePath: string,
  rest: readonly string[],
  extraFile?: string,
): string[] {
  return [
    'compose',
    '-p',
    PROJECT,
    '-f',
    'compose.yaml',
    '-f',
    overridePath,
    ...(extraFile === undefined || extraFile === '' ? [] : ['-f', extraFile]),
    '--profile',
    'addons',
    ...rest,
  ];
}

export const upArgs = (overridePath: string, build: boolean, extraFile?: string): string[] =>
  composeArgs(
    overridePath,
    ['up', '-d', build ? '--build' : '--no-build', '--wait', 'api', 'worker', 'trustdesk'],
    extraFile,
  );

export const downArgs = (overridePath: string, extraFile?: string): string[] =>
  composeArgs(overridePath, ['down', '-v', '--remove-orphans'], extraFile);

/** What the stack's worker really ran with, read from its container after `up` (D-1920). */
export interface WorkerSettings {
  /** null: the worker sends no reasoning_effort. */
  readonly reasoning_effort: ReasoningEffort | null;
}

/** Where `up` writes the worker settings; eval:trustdesk copies them into its report. */
export const workerSettingsPath = (dir: string): string => join(dir, 'trustdesk-stack.worker.json');

/** The env var that hands that path to eval:trustdesk. */
export const WORKER_SETTINGS_ENV = 'RELAY_EVAL_WORKER_SETTINGS';

/**
 * The settings from one worker container's `NAME=value` env list. Only the effort is kept: the
 * list also holds the model key, so nothing else from it is returned or printed.
 */
export function workerSettingsFrom(env: readonly string[]): WorkerSettings {
  const line = env.findLast((e) => e.startsWith('AI_REASONING_EFFORT='));
  const value = (line?.slice('AI_REASONING_EFFORT='.length) ?? '').trim();
  if (value === '') return { reasoning_effort: null };
  const effort = REASONING_EFFORTS.find((e) => e === value);
  // The worker refuses to start on an unknown value, so this means the container changed under us.
  if (effort === undefined) throw new Error('the worker runs with an unknown AI_REASONING_EFFORT');
  return { reasoning_effort: effort };
}

/** Every worker container must agree, or the report could not say which effort a case ran on. */
export function oneWorkerSettings(each: readonly WorkerSettings[]): WorkerSettings {
  const [first, ...rest] = each;
  if (first === undefined) throw new Error('the stack has no worker container');
  if (rest.some((s) => s.reasoning_effort !== first.reasoning_effort))
    throw new Error("the stack's workers run with different AI_REASONING_EFFORT values");
  return first;
}

/** Reads the file `up` wrote; anything else in it, or a missing field, is refused. */
export function parseWorkerSettings(text: string): WorkerSettings {
  const v: unknown = JSON.parse(text);
  const effort: unknown =
    typeof v === 'object' && v !== null && 'reasoning_effort' in v ? v.reasoning_effort : undefined;
  if (effort === null) return { reasoning_effort: null };
  const known = REASONING_EFFORTS.find((e) => e === effort);
  if (known === undefined)
    throw new Error('the worker settings file has no valid reasoning_effort');
  return { reasoning_effort: known };
}

export interface SeedTarget {
  readonly apiUrl: string;
  readonly token: string;
  readonly workflow: string;
  readonly fetch: typeof fetch;
  /** How long a 503 or a refused connection is retried; the api can answer before its pool is warm. */
  readonly readyWithinMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

// A reset after connecting may follow a request that landed, so only a refusal counts.
const NOT_LISTENING = new Set(['ECONNREFUSED']);

/** Only a connection that never got through is safe to send again; a timeout may have landed. */
function notListening(err: unknown): boolean {
  const cause: unknown = err instanceof Error ? err.cause : undefined;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    typeof cause.code === 'string' &&
    NOT_LISTENING.has(cause.code)
  );
}

/** The TrustDesk token in the secrets store, then the workflow created and published. */
export async function seed(t: SeedTarget): Promise<void> {
  const sleep = t.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = t.now ?? Date.now;
  const deadline = now() + (t.readyWithinMs ?? 30_000);
  const send = (path: string, method: string, body?: string): Promise<Response> =>
    t.fetch(`${t.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${t.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(15_000),
    });
  const call = async (path: string, method: string, body?: string): Promise<void> => {
    for (;;) {
      let status: number;
      try {
        status = (await send(path, method, body)).status;
      } catch (err) {
        if (!notListening(err) || now() >= deadline)
          throw new Error(`${method} ${path} could not connect`, { cause: err });
        status = 0;
      }
      // The body may echo the request; only the status is safe to print.
      if (status >= 200 && status < 300) return;
      if ((status !== 0 && status !== 503) || now() >= deadline)
        throw new Error(`${method} ${path} answered ${String(status)}`);
      await sleep(1_000);
    }
  };
  await call('/secrets/TRUSTDESK_TOKEN', 'PUT', JSON.stringify({ value: `Bearer ${t.token}` }));
  await call('/workflows', 'POST', t.workflow);
  await call('/workflows/wf_trustdesk_triage/publish', 'POST');
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const [verb, dir] = process.argv.slice(2);
  const build = !process.argv.includes('--no-build');
  const mock = process.argv.includes('--mock');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  if ((verb !== 'up' && verb !== 'down') || dir === undefined) {
    process.stderr.write('usage: trustdesk-stack.ts up|down <dir> [--no-build] [--mock]\n');
    process.exit(2);
  }
  const override = join(dir, 'trustdesk-stack.override.yaml');
  // A host whose egress needs a proxy and CA in the containers adds them here, outside the repo.
  const extra = process.env.RELAY_EVAL_COMPOSE_EXTRA;
  writeFileSync(override, overrideYaml(mock));
  const docker = (args: readonly string[]) =>
    execFileSync('docker', [...args], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
  // Output stays in this process: the inspected env holds the model key.
  const dockerRead = (args: readonly string[]): string =>
    execFileSync('docker', [...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  const readWorkerSettings = (): WorkerSettings => {
    const ids = dockerRead(composeArgs(override, ['ps', '-q', 'worker'], extra))
      .split('\n')
      .filter((id) => id.trim() !== '');
    return oneWorkerSettings(
      ids.map((id) => {
        let env: unknown;
        try {
          env = JSON.parse(dockerRead(['inspect', '--format', '{{json .Config.Env}}', id.trim()]));
        } catch {
          // A parse error quotes its input, which holds the model key: say only what failed.
          throw new Error('docker inspect gave no readable env for the worker');
        }
        if (!Array.isArray(env) || !env.every((e): e is string => typeof e === 'string'))
          throw new Error('docker inspect gave no env list for the worker');
        return workerSettingsFrom(env);
      }),
    );
  };
  try {
    // A stack left by --keep-stack would answer 409 on the workflow, so every run starts empty.
    docker(downArgs(override, extra));
    if (verb === 'up') {
      docker(upArgs(override, build, extra));
      writeFileSync(workerSettingsPath(dir), `${JSON.stringify(readWorkerSettings())}\n`);
      await seed({
        apiUrl: STACK_ENDPOINTS.RELAY_API_URL,
        token: process.env.RELAY_DEMO_TOKEN ?? '',
        workflow: readFileSync(
          join(root, 'examples/support-triage/trustdesk-workflow.json'),
          'utf8',
        ),
        fetch,
      });
    }
  } catch (err) {
    process.stderr.write(
      `trustdesk stack ${verb} failed: ${err instanceof Error ? err.message : 'unknown error'}\n`,
    );
    process.exit(1);
  }
}
