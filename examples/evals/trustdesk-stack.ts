import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  try {
    // A stack left by --keep-stack would answer 409 on the workflow, so every run starts empty.
    docker(downArgs(override, extra));
    if (verb === 'up') {
      docker(upArgs(override, build, extra));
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
