import { readFileSync } from 'node:fs';
import { z } from 'zod';

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
// Long and without whitespace, so a placeholder or a pasted line break can't pass for one.
const token = z.string().min(32).regex(/^\S+$/, 'no whitespace');
const postgresUrl = z.url().refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL');
// Compose puts the ledger login's password into its URL raw, so only hex is safe there (#1292).
const ledgerUrl = postgresUrl.refine(
  (v) => URL.canParse(v) && /^[0-9a-f]{32,}$/i.test(new URL(v).password),
  'its password (RELAY_DEMO_LEDGER_DB_PASSWORD) must be 32 or more hex characters',
);
const level = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info');

export class ConfigError extends Error {
  constructor(readonly variables: readonly string[]) {
    super(`invalid chaos config: ${variables.join(', ')}`);
    this.name = 'ConfigError';
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** `X_FILE` wins over `X`, so compose can hand tokens over as secrets. */
function withFiles(env: Env, names: readonly string[]): Env {
  const out: Record<string, string | undefined> = { ...env };
  for (const name of names) {
    const file = env[`${name}_FILE`];
    if (file !== undefined && file !== '') out[name] = readFileSync(file, 'utf8').trim();
  }
  return out;
}

function parse<S extends z.ZodType>(schema: S, env: Env): z.infer<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new ConfigError([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
  return parsed.data;
}

export const GATE_ENV_SCHEMA = z.object({
  LOG_LEVEL: level,
  CHAOS_GATE_TOKEN: token,
  CHAOS_GATE_HOST: z.string().min(1).default('0.0.0.0'),
  CHAOS_GATE_PORT: int(1, 65_535).default(8_097),
  DOCKER_SOCKET: z.string().min(1).default('/var/run/docker.sock'),
  // Only containers of this compose project are targets, so a second stack on the same Docker
  // daemon is out of reach. Compose sets it from COMPOSE_PROJECT_NAME.
  CHAOS_GATE_PROJECT: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  // When the last kill happened, kept on a volume so a restarted gate still waits out the gap.
  CHAOS_GATE_STATE_FILE: z.string().min(1).optional(),
  // REQ-491: one kill per 30 s across every visitor; tests may shorten it, never below 1 s.
  CHAOS_KILL_GAP_MS: int(1_000, 3_600_000).default(30_000),
  // REQ-490: a killed worker comes back after this, 0 for never.
  CHAOS_RESTART_AFTER_MS: int(0, 3_600_000).default(10_000),
});

// A restart inside the gap means at most one worker is ever down because of the gate.
const GATE_ENV = GATE_ENV_SCHEMA.refine((e) => e.CHAOS_RESTART_AFTER_MS < e.CHAOS_KILL_GAP_MS, {
  error: 'must be below CHAOS_KILL_GAP_MS',
  path: ['CHAOS_RESTART_AFTER_MS'],
});

export const CONTROLLER_ENV_SCHEMA = z.object({
  LOG_LEVEL: level,
  RELAY_CHAOS_TOKEN: token,
  // Unset on a host with no Docker socket (the Render trial, D-1714): no gate, so no kill route.
  CHAOS_GATE_TOKEN: token.optional(),
  CHAOS_GATE_URL: z.url({ protocol: /^https?$/ }).default('http://chaos-gate:8097'),
  CHAOS_HOST: z.string().min(1).default('0.0.0.0'),
  CHAOS_PORT: int(1, 65_535).default(8_096),
  DATABASE_URL: postgresUrl,
  // The mock GitHub ledger's own login, a member of relay_demo_mock (#1274); unset, DATABASE_URL.
  RELAY_DEMO_LEDGER_DATABASE_URL: ledgerUrl.optional(),
  // The demo's counters read its ledger (REQ-490).
  MOCK_WORLD_URL: z.url({ protocol: /^https?$/ }).default('http://mock-world:9210'),
  // How slowly the mock world answers, so a visitor can catch a step holding its lease. Below
  // the worker's 5 s HTTP_TIMEOUT_MS, or every call would time out. 0 leaves it alone.
  RELAY_DEMO_MOCK_LATENCY_MS: int(0, 4_000).default(0),
  // The switchable email provider (REQ-585): the port the worker's NOTIFY_EMAIL_URL names.
  // 0 runs no relay and offers no outage. An outage closes it for RELAY_DEMO_EMAIL_OUTAGE_MS,
  // and a new one can start a minute after the last.
  RELAY_DEMO_EMAIL_PORT: int(0, 65_535).default(0),
  RELAY_DEMO_EMAIL_OUTAGE_MS: int(1_000, 55_000).default(45_000),
  // Reset the mock world once any seeded order is refunded and no demo run is live, so the
  // refund showcase keeps working (REQ-585). Off unless the demo overlay turns it on.
  RELAY_DEMO_ORDER_RESET: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // The scripted demo model (REQ-509): the port the demo workers' AI_BASE_URL names, 0 for none.
  // It answers the showcase templates' ai steps from their samples, read from this folder.
  RELAY_DEMO_MODEL_PORT: int(0, 65_535).default(0),
  RELAY_DEMO_TEMPLATES_DIR: z.string().min(1).default('/relay/templates'),
  // The mock GitHub (REQ-509 part three): the port the incident showcase's seeded URL names, 0
  // for none. It answers only a request carrying `Bearer <RELAY_DEMO_GITHUB_TOKEN>`, the value
  // the demo stores as the template's GITHUB_TOKEN secret.
  RELAY_DEMO_GITHUB_PORT: int(0, 65_535).default(0),
  RELAY_DEMO_GITHUB_TOKEN: token.optional(),
});

// One leaked token must not open both doors: the gate's token reaches Docker directly.
const CONTROLLER_ENV = CONTROLLER_ENV_SCHEMA.refine(
  (e) => e.RELAY_CHAOS_TOKEN !== e.CHAOS_GATE_TOKEN,
  { error: 'must differ from RELAY_CHAOS_TOKEN', path: ['CHAOS_GATE_TOKEN'] },
).refine((e) => e.RELAY_DEMO_GITHUB_PORT === 0 || e.RELAY_DEMO_GITHUB_TOKEN !== undefined, {
  error: 'required with RELAY_DEMO_GITHUB_PORT',
  path: ['RELAY_DEMO_GITHUB_TOKEN'],
});

export function loadGateConfig(env: Env = process.env) {
  return parse(GATE_ENV, withFiles(env, ['CHAOS_GATE_TOKEN']));
}

export function loadControllerConfig(env: Env = process.env) {
  return parse(
    CONTROLLER_ENV,
    withFiles(env, [
      'RELAY_CHAOS_TOKEN',
      'CHAOS_GATE_TOKEN',
      'RELAY_DEMO_GITHUB_TOKEN',
      'RELAY_DEMO_LEDGER_DATABASE_URL',
    ]),
  );
}
