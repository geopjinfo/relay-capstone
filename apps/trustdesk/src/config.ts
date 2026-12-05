import { z } from 'zod';

const int = (min = 1, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max);

// TrustDesk's own env schema; it shares no variable with Relay. Only this file reads env.
export const TRUSTDESK_ENV_SCHEMA = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  TRUSTDESK_DATABASE_URL: z
    .url()
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL'),
  // Loopback for host runs; compose sets 0.0.0.0 inside the container network.
  TRUSTDESK_HOST: z.string().min(1).default('127.0.0.1'),
  TRUSTDESK_PORT: int(1, 65_535).default(8_095),
  // A folder in the brief's layout; unset or empty means the bundled dataset (D-610).
  TRUSTDESK_DATA_DIR: z.string().optional(),
  // Relay's api, asked whether a caller's bearer token is valid (REQ-541).
  TRUSTDESK_RELAY_URL: z
    .url({ protocol: /^https?$/ })
    .refine((v) => {
      const u = URL.canParse(v) ? new URL(v) : undefined;
      return u?.username === '' && u.password === '';
    }, 'no credentials')
    .default('http://127.0.0.1:8080'),
  TRUSTDESK_RELAY_TIMEOUT_MS: int(100, 30_000).default(3_000),
  // How long an accepted token is trusted before Relay is asked again; 0 asks every time.
  TRUSTDESK_AUTH_CACHE_MS: int(0, 300_000).default(30_000),
  // REQ-545: the credential the worker adds to order_action calls (its ORDER_ACTION_TOKEN).
  // Unset or empty turns the refund review tool off: every call is 403.
  TRUSTDESK_TOOL_TOKEN: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(32).regex(/^\S+$/, 'no whitespace').optional(),
  ),
  // Under the 10 s stop grace period compose gives it.
  TRUSTDESK_DRAIN_MS: int(1, 9_000).default(5_000),
});

export class ConfigError extends Error {
  constructor(readonly variables: readonly string[]) {
    super(`invalid trustdesk config: ${variables.join(', ')}`);
    this.name = 'ConfigError';
  }
}

export function loadTrustdeskConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const parsed = TRUSTDESK_ENV_SCHEMA.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
  }
  const e = parsed.data;
  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.TRUSTDESK_DATABASE_URL,
    http: { host: e.TRUSTDESK_HOST, port: e.TRUSTDESK_PORT, drainMs: e.TRUSTDESK_DRAIN_MS },
    relay: { baseUrl: e.TRUSTDESK_RELAY_URL, timeoutMs: e.TRUSTDESK_RELAY_TIMEOUT_MS },
    authCacheMs: e.TRUSTDESK_AUTH_CACHE_MS,
    toolToken: e.TRUSTDESK_TOOL_TOKEN ?? null,
    dataDir:
      e.TRUSTDESK_DATA_DIR === undefined || e.TRUSTDESK_DATA_DIR === ''
        ? undefined
        : e.TRUSTDESK_DATA_DIR,
  });
}

export type TrustdeskConfig = ReturnType<typeof loadTrustdeskConfig>;
