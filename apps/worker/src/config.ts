import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import type { DatabasePoolConfig } from '@relay/db';

const int = (min = 1, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const url = z.url();

// The worker's rows of the SAD section 13 env schema. Nothing else reads process.env.
export const WORKER_ENV_SCHEMA = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: url.refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL'),
    DATABASE_POOL_MAX: int(1, 50).default(10),
    DATABASE_STATEMENT_TIMEOUT_MS: int().default(5_000),
    DATABASE_IDLE_TX_TIMEOUT_MS: int().default(15_000),
    WORKER_ID: z.string().min(1).optional(),
    // 0 asks the OS for a free port, so tests can run several workers on one host.
    WORKER_METRICS_PORT: int(0, 65_535).default(9_464),
    // Loopback unless compose sets 0.0.0.0 inside its network; the port is never published.
    METRICS_HOST: z.string().min(1).default('127.0.0.1'),
    // D-025: 20 s TTL and a 5 s heartbeat, both on the database clock.
    WORKER_LEASE_MS: int().default(20_000),
    WORKER_HEARTBEAT_MS: int().default(5_000),
    WORKER_POLL_MS: int().default(500),
    WORKER_CONCURRENCY: int().default(1),
    WORKER_DRAIN_MS: int().default(30_000),
    MAX_RECLAIMS: int().default(10),
    ENGINE_MAX_STEPS_CEILING: int(51).default(1_000),
    MOCK_WORLD_URL: url
      .refine((v) => !v.endsWith('/'), 'must not end with /')
      .default('http://localhost:9210'),
    HTTP_TIMEOUT_MS: int().default(5_000),
    HTTP_MAX_RETRIES: int(0, 10).default(5),
    RETRY_BASE_MS: int().default(2_000),
    RETRY_CAP_MS: int().default(30_000),
    UPSTREAM_MAX_RESPONSE_BYTES: int().default(1_048_576),
    AI_PROVIDER: z.enum(['mock', 'direct', 'prism']).default('mock'),
    AI_BASE_URL: url.default('http://localhost:9001/v1'),
    AI_MODEL: z.string().min(1),
    AI_API_KEY: z.string().min(1),
    AI_TIMEOUT_MS: int().default(15_000),
    AI_MAX_TOKENS: int().default(1_024),
    OTEL_ENABLED: bool.default(false),
    OTEL_EXPORTER_OTLP_ENDPOINT: url.default('http://localhost:4318'),
  })
  .superRefine((env, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (env.WORKER_HEARTBEAT_MS >= env.WORKER_LEASE_MS / 2) {
      issue('WORKER_HEARTBEAT_MS', 'must be below WORKER_LEASE_MS / 2');
    }
    // One connection per in-flight run plus one for the claim loop (SAD 13.1.5).
    if (env.DATABASE_POOL_MAX < env.WORKER_CONCURRENCY + 1) {
      issue('DATABASE_POOL_MAX', 'must be at least WORKER_CONCURRENCY + 1');
    }
    if (env.RETRY_CAP_MS < env.RETRY_BASE_MS)
      issue('RETRY_CAP_MS', 'must be at least RETRY_BASE_MS');
    if (env.AI_PROVIDER === 'direct' && env.AI_MODEL.endsWith('-latest')) {
      issue('AI_MODEL', 'must be a dated model id, not a -latest alias, with AI_PROVIDER=direct');
    }
  });

export type LogLevel = z.infer<typeof WORKER_ENV_SCHEMA>['LOG_LEVEL'];

export interface WorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly workerId: string;
  readonly log: { readonly level: LogLevel; readonly workerId: string };
  readonly database: DatabasePoolConfig;
  readonly lease: {
    readonly owner: string;
    readonly leaseMs: number;
    readonly heartbeatMs: number;
    readonly maxReclaims: number;
  };
  readonly runner: {
    readonly pollMs: number;
    readonly concurrency: number;
    readonly drainMs: number;
  };
  readonly metrics: { readonly host: string; readonly port: number };
  readonly engine: {
    readonly maxStepsCeiling: number;
    readonly maxAttempts: number;
    readonly retryBaseMs: number;
    readonly retryCapMs: number;
  };
  readonly mockWorld: {
    readonly baseUrl: string;
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
  };
  readonly ai: {
    readonly provider: 'mock' | 'direct' | 'prism';
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKey: string;
    readonly timeoutMs: number;
    readonly maxTokens: number;
    readonly maxResponseBytes: number;
  };
  readonly otel: { readonly enabled: boolean; readonly endpoint: string };
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  constructor(
    readonly variables: readonly string[],
    message: string,
  ) {
    super(message);
  }
}

/** Parses the worker's env once at startup; a bad value throws naming the variable (REQ-070). */
export function loadWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  const parsed = WORKER_ENV_SCHEMA.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    const variables = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))];
    throw new ConfigError(variables, `invalid worker config\n  ${lines.join('\n  ')}`);
  }
  const e = parsed.data;
  const workerId =
    e.WORKER_ID ?? `${hostname()}:${String(process.pid)}:${randomBytes(3).toString('hex')}`;
  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    workerId,
    log: { level: e.LOG_LEVEL, workerId },
    database: {
      connectionString: e.DATABASE_URL,
      max: e.DATABASE_POOL_MAX,
      applicationName: `relay-worker:${workerId}`,
      statementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: e.DATABASE_IDLE_TX_TIMEOUT_MS,
    },
    lease: {
      owner: workerId,
      leaseMs: e.WORKER_LEASE_MS,
      heartbeatMs: e.WORKER_HEARTBEAT_MS,
      maxReclaims: e.MAX_RECLAIMS,
    },
    runner: {
      pollMs: e.WORKER_POLL_MS,
      concurrency: e.WORKER_CONCURRENCY,
      drainMs: e.WORKER_DRAIN_MS,
    },
    metrics: { host: e.METRICS_HOST, port: e.WORKER_METRICS_PORT },
    engine: {
      maxStepsCeiling: e.ENGINE_MAX_STEPS_CEILING,
      maxAttempts: e.HTTP_MAX_RETRIES + 1,
      retryBaseMs: e.RETRY_BASE_MS,
      retryCapMs: e.RETRY_CAP_MS,
    },
    mockWorld: {
      baseUrl: e.MOCK_WORLD_URL,
      timeoutMs: e.HTTP_TIMEOUT_MS,
      maxResponseBytes: e.UPSTREAM_MAX_RESPONSE_BYTES,
    },
    ai: {
      provider: e.AI_PROVIDER,
      baseUrl: e.AI_BASE_URL,
      model: e.AI_MODEL,
      apiKey: e.AI_API_KEY,
      timeoutMs: e.AI_TIMEOUT_MS,
      maxTokens: e.AI_MAX_TOKENS,
      maxResponseBytes: e.UPSTREAM_MAX_RESPONSE_BYTES,
    },
    otel: { enabled: e.OTEL_ENABLED, endpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT },
  });
}

/** The process's own env: the only place outside tests that reads process.env (CODING_STANDARDS 4). */
export function loadWorkerConfigFromProcess(): WorkerConfig {
  return loadWorkerConfig(process.env);
}
