import { readFileSync } from 'node:fs';
import { z } from 'zod';

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
// Long and without whitespace, so a placeholder or a pasted line break can't pass for one.
const token = z.string().min(32).regex(/^\S+$/, 'no whitespace');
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
  // REQ-491: one kill per 30 s across every visitor; tests may shorten it, never below 1 s.
  CHAOS_KILL_GAP_MS: int(1_000, 3_600_000).default(30_000),
});

export const CONTROLLER_ENV_SCHEMA = z.object({
  LOG_LEVEL: level,
  RELAY_CHAOS_TOKEN: token,
  CHAOS_GATE_TOKEN: token,
  CHAOS_GATE_URL: z.url({ protocol: /^https?$/ }).default('http://chaos-gate:8097'),
  CHAOS_HOST: z.string().min(1).default('0.0.0.0'),
  CHAOS_PORT: int(1, 65_535).default(8_096),
  DATABASE_URL: z.url().refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL'),
});

// One leaked token must not open both doors: the gate's token reaches Docker directly.
const CONTROLLER_ENV = CONTROLLER_ENV_SCHEMA.refine(
  (e) => e.RELAY_CHAOS_TOKEN !== e.CHAOS_GATE_TOKEN,
  { error: 'must differ from RELAY_CHAOS_TOKEN', path: ['CHAOS_GATE_TOKEN'] },
);

export function loadGateConfig(env: Env = process.env) {
  return parse(GATE_ENV_SCHEMA, withFiles(env, ['CHAOS_GATE_TOKEN']));
}

export function loadControllerConfig(env: Env = process.env) {
  return parse(CONTROLLER_ENV, withFiles(env, ['RELAY_CHAOS_TOKEN', 'CHAOS_GATE_TOKEN']));
}
