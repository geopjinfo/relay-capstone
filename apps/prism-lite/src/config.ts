import { z } from 'zod';
import { loadLocalKeks, ProviderAllowlist } from './provider-connection-dependencies.js';

const int = (min = 1, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase hex sha256');

/**
 * The pinned MiniLM file (REQ-525, D-1722): sentence-transformers/all-MiniLM-L6-v2 at revision
 * 1110a243fdf4706b3f48f1d95db1a4f5529b4d41, onnx/model.onnx. The image fetches it by this hash.
 */
export const MINILM_MODEL_SHA256 =
  '6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452';
const MINILM_DIR = '/relay/models/minilm-1';

// A provider base URL, up to and including /v1, as the client appends /chat/completions.
const v1Url = z.url().refine((v) => /\/v1\/?$/.test(v), 'must end in /v1');

// Prism-lite shares RELAY_PROFILE with Relay (D-235). Graded refuses to start the gateway,
// and provider connections require production. Only this file reads env.
export const PRISM_ENV_SCHEMA = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Compose passes an unset variable as '', which means the same as unset.
  RELAY_PROFILE: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['graded', 'production']).optional(),
  ),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  PRISM_DATABASE_URL: z
    .url()
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL'),
  // Loopback for host runs; compose sets 0.0.0.0 inside the container network.
  PRISM_HOST: z.string().min(1).default('127.0.0.1'),
  PRISM_PORT: int(1, 65_535).default(8_090),
  PRISM_ALPHA_URL: v1Url.default('http://localhost:9001/v1'),
  PRISM_BETA_URL: v1Url.default('http://localhost:9002/v1'),
  PRISM_UPSTREAM_API_KEY: z.string().min(1).default('mock-key'),
  PRISM_ATTEMPT_TIMEOUT_MS: int().default(30_000),
  PRISM_MIN_ATTEMPT_MS: int().default(100),
  PRISM_DEFAULT_MAX_TOKENS: int().default(1_024),
  // Must stay above twice PRISM_STREAM_IDLE_MS, which loadPrismConfig checks.
  PRISM_HOLD_GRACE_MS: int().default(45_000),
  PRISM_SWEEP_MS: int().default(30_000),
  // REQ-522: full-jitter backoff between a showcase key's retries on one target.
  PRISM_RETRY_BASE_MS: int(1, 60_000).default(200),
  PRISM_RETRY_CAP_MS: int(1, 60_000).default(2_000),
  // REQ-280: how long an exact-match cache entry lives; 0 turns the cache off.
  PRISM_CACHE_TTL_SECONDS: int(0, 2_592_000).default(0),
  // REQ-570: a step's retry gets its finished answer back for 24 h instead of a second paid call.
  PRISM_ANSWER_REPLAY: z.enum(['true', 'false']).default('false'),
  // REQ-421: skip a workspace connection after failures in a row, for a cool-down. Off by default.
  PRISM_CIRCUIT_BREAKER: z.enum(['true', 'false']).default('false'),
  PRISM_BREAKER_FAILURES: int(1, 100).default(5),
  PRISM_BREAKER_COOLDOWN_MS: int(1_000, 3_600_000).default(30_000),
  PRISM_MAX_RESPONSE_BYTES: int().default(1_048_576),
  // REQ-523: a stream's longest gap between events, and its longest total time.
  PRISM_STREAM_IDLE_MS: int(100, 300_000).default(15_000),
  PRISM_STREAM_MAX_MS: int(1_000, 3_600_000).default(300_000),
  // Under the 10 s stop grace period compose gives it.
  PRISM_DRAIN_MS: int(1, 9_000).default(5_000),
  // Same names as Relay's api and worker (SAD 12); spans go to the collector Relay uses (REQ-425).
  OTEL_ENABLED: z.enum(['true', 'false']).default('false'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().default('http://localhost:4318'),
  // The migrate step upserts one demo key from these; unset, it seeds nothing.
  // Compose passes an unset variable as '', which means the same as unset.
  PRISM_DEMO_KEY: z.union([z.literal(''), z.string().min(32)]).optional(),
  PRISM_DEMO_RPM: int().default(60),
  // The Relay api's bearer token for the admin routes (REQ-419); unset or '', none are served.
  PRISM_ADMIN_TOKEN: z.union([z.literal(''), z.string().min(32)]).optional(),
  PRISM_PROVIDER_CONNECTIONS: z.enum(['true', 'false']).default('false'),
  // REQ-423: admin-minted keys for apps outside Relay. Production only, and they route through
  // a workspace's provider connections, so those must be on too.
  PRISM_EXTERNAL_KEYS: z.enum(['true', 'false']).default('false'),
  PRISM_PROVIDER_ALLOWLIST: z.string().optional(),
  PRISM_PROVIDER_KEK: z.string().optional(),
  PRISM_PROVIDER_KEK_FILE: z.string().optional(),
  PRISM_PROVIDER_KEK_PREVIOUS: z.string().optional(),
  PRISM_DEMO_BUDGET_MICROS: int(0).default(5_000_000),
  // REQ-653: the one key that may bring a caller's own provider key, for the hosted trial's
  // visitors. Unset or '', there is no such key and the header is refused on every call.
  PRISM_BYOK_KEY: z.union([z.literal(''), z.string().min(32)]).optional(),
  PRISM_BYOK_RPM: int(1, 100_000).default(30),
  // The caller's provider bills the call; this only bounds what the meter will hold for it.
  PRISM_BYOK_BUDGET_MICROS: int(0, 1_000_000_000_000).default(1_000_000_000),
  PRISM_BYOK_ALLOWLIST: z.string().optional(),
  // REQ-416: each workspace's run key, minted through the admin API; the same as set_run_key's bounds.
  PRISM_RUN_KEY_RPM: int(1, 100_000).default(600),
  PRISM_RUN_KEY_BUDGET_MICROS: int(0, 1_000_000_000_000).default(100_000_000),
  // The migrate step seeds the pack from this folder (REQ-521); unset or '', it seeds none.
  PRISM_PACK_DIR: z.string().optional(),
  // REQ-525: the local embedding model for the semantic cache; off until the cache uses it.
  PRISM_EMBEDDER: z.enum(['off', 'onnx']).default('off'),
  PRISM_EMBED_MODEL_PATH: z.string().min(1).default(`${MINILM_DIR}/model.onnx`),
  PRISM_EMBED_MODEL_SHA256: sha256.default(MINILM_MODEL_SHA256),
  PRISM_EMBED_VOCAB_PATH: z.string().min(1).default(`${MINILM_DIR}/vocab.txt`),
  PRISM_EMBED_VOCAB_SHA256: sha256.optional(),
  PRISM_EMBED_MAX_TOKENS: int(8, 512).default(256),
  // REQ-524: the lowest similarity served from the semantic cache; unset or '', the cache is off.
  // It is picked on the calibration split by the paraphrase eval (REQ-526), never by hand.
  PRISM_SEMANTIC_CACHE_THRESHOLD: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().gt(0).lte(1).optional(),
  ),
  PRISM_SEMANTIC_CACHE_CANDIDATES: int(1, 1_000).default(200),
});

/**
 * The ONNX runtime starts usage telemetry uploads with its first session unless this is set; the
 * gateway never sends data anywhere it wasn't configured to (D-1722). It is read at that first
 * session, so setting it just before is enough.
 */
export function disableOnnxTelemetry(env: Record<string, string | undefined> = process.env): void {
  env.ORT_DISABLE_TELEMETRY = '1';
}

export class ConfigError extends Error {
  constructor(
    readonly variables: readonly string[],
    reason?: string,
  ) {
    super(`invalid prism-lite config: ${variables.join(', ')}${reason ? ` (${reason})` : ''}`);
    this.name = 'ConfigError';
  }
}

export function loadPrismConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  const parsed = PRISM_ENV_SCHEMA.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
  }
  const e = parsed.data;
  // The graded stack stays on the mock LLM, so the gateway never runs as part of it (REQ-410).
  if (e.RELAY_PROFILE === 'graded') {
    throw new ConfigError(['RELAY_PROFILE'], 'the AI gateway never runs under graded');
  }
  const packDir = e.PRISM_PACK_DIR === '' ? undefined : e.PRISM_PACK_DIR;
  // The pack's key values are public in the repo, so they never become live production keys.
  if (packDir !== undefined && e.RELAY_PROFILE === 'production') {
    throw new ConfigError(['PRISM_PACK_DIR'], 'the seed pack is never loaded under production');
  }
  if (e.PRISM_RETRY_CAP_MS < e.PRISM_RETRY_BASE_MS) {
    throw new ConfigError(['PRISM_RETRY_CAP_MS'], 'must be at least PRISM_RETRY_BASE_MS');
  }
  // A stalled write can take two idle windows (the event, then its error event) before the stream
  // settles, and the hold must outlive that.
  if (2 * e.PRISM_STREAM_IDLE_MS >= e.PRISM_HOLD_GRACE_MS) {
    throw new ConfigError(
      ['PRISM_STREAM_IDLE_MS', 'PRISM_HOLD_GRACE_MS'],
      'PRISM_HOLD_GRACE_MS must be more than twice PRISM_STREAM_IDLE_MS',
    );
  }
  const providerConnections =
    e.PRISM_PROVIDER_CONNECTIONS === 'true' ? connectionConfig(e) : undefined;
  // Every file the embedder reads is pinned, the vocab included: a different one splits text differently.
  if (e.PRISM_EMBEDDER === 'onnx' && e.PRISM_EMBED_VOCAB_SHA256 === undefined) {
    throw new ConfigError(['PRISM_EMBED_VOCAB_SHA256'], 'required when PRISM_EMBEDDER=onnx');
  }
  const embedder =
    e.PRISM_EMBEDDER === 'onnx' && e.PRISM_EMBED_VOCAB_SHA256 !== undefined
      ? {
          name: 'minilm-l6-v2',
          modelPath: e.PRISM_EMBED_MODEL_PATH,
          modelSha256: e.PRISM_EMBED_MODEL_SHA256,
          vocabPath: e.PRISM_EMBED_VOCAB_PATH,
          vocabSha256: e.PRISM_EMBED_VOCAB_SHA256,
          maxTokens: e.PRISM_EMBED_MAX_TOKENS,
        }
      : undefined;
  const threshold = e.PRISM_SEMANTIC_CACHE_THRESHOLD;
  if (threshold !== undefined && embedder === undefined) {
    throw new ConfigError(['PRISM_SEMANTIC_CACHE_THRESHOLD'], 'needs PRISM_EMBEDDER=onnx');
  }
  if (threshold !== undefined && e.PRISM_CACHE_TTL_SECONDS === 0) {
    throw new ConfigError(['PRISM_SEMANTIC_CACHE_THRESHOLD'], 'needs PRISM_CACHE_TTL_SECONDS');
  }
  const semanticCache =
    threshold === undefined
      ? undefined
      : { threshold, candidates: e.PRISM_SEMANTIC_CACHE_CANDIDATES };
  const adminToken = e.PRISM_ADMIN_TOKEN === '' ? undefined : e.PRISM_ADMIN_TOKEN;
  const byok = byokConfig(e);
  if (e.PRISM_EXTERNAL_KEYS === 'true' && providerConnections === undefined) {
    throw new ConfigError(
      ['PRISM_EXTERNAL_KEYS'],
      'external keys need PRISM_PROVIDER_CONNECTIONS, which needs production',
    );
  }
  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    profile: e.RELAY_PROFILE,
    providerConnections,
    byok,
    externalKeys: e.PRISM_EXTERNAL_KEYS === 'true',
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.PRISM_DATABASE_URL,
    http: { host: e.PRISM_HOST, port: e.PRISM_PORT, drainMs: e.PRISM_DRAIN_MS },
    upstream: {
      baseUrls: { alpha: e.PRISM_ALPHA_URL, beta: e.PRISM_BETA_URL },
      apiKey: e.PRISM_UPSTREAM_API_KEY,
      maxResponseBytes: e.PRISM_MAX_RESPONSE_BYTES,
    },
    gateway: {
      attemptTimeoutMs: e.PRISM_ATTEMPT_TIMEOUT_MS,
      minAttemptMs: e.PRISM_MIN_ATTEMPT_MS,
      defaultMaxTokens: e.PRISM_DEFAULT_MAX_TOKENS,
      holdGraceMs: e.PRISM_HOLD_GRACE_MS,
      cacheTtlMs: e.PRISM_CACHE_TTL_SECONDS * 1_000,
      answerReplay: e.PRISM_ANSWER_REPLAY === 'true',
      streamIdleMs: e.PRISM_STREAM_IDLE_MS,
      streamMaxMs: e.PRISM_STREAM_MAX_MS,
      retryBaseMs: e.PRISM_RETRY_BASE_MS,
      retryCapMs: e.PRISM_RETRY_CAP_MS,
    },
    breaker: {
      trip: e.PRISM_CIRCUIT_BREAKER === 'true',
      failures: e.PRISM_BREAKER_FAILURES,
      coolDownMs: e.PRISM_BREAKER_COOLDOWN_MS,
    },
    sweepMs: e.PRISM_SWEEP_MS,
    tracing: { enabled: e.OTEL_ENABLED === 'true', endpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT },
    adminToken,
    // In production the browser never calls the gateway; Relay's console proxies it (ADR-0006).
    opsConsole: adminToken !== undefined && e.RELAY_PROFILE !== 'production',
    packDir,
    embedder,
    semanticCache,
    demoKey:
      e.PRISM_DEMO_KEY === undefined || e.PRISM_DEMO_KEY === ''
        ? undefined
        : {
            key: e.PRISM_DEMO_KEY,
            rpmLimit: e.PRISM_DEMO_RPM,
            monthlyBudgetMicros: BigInt(e.PRISM_DEMO_BUDGET_MICROS),
          },
  });
}

/** REQ-653: the byok key and the only providers and models it may call. */
function byokConfig(e: z.infer<typeof PRISM_ENV_SCHEMA>) {
  const key = e.PRISM_BYOK_KEY === '' ? undefined : e.PRISM_BYOK_KEY;
  const raw = e.PRISM_BYOK_ALLOWLIST === '' ? undefined : e.PRISM_BYOK_ALLOWLIST;
  if (key === undefined) {
    if (raw !== undefined)
      throw new ConfigError(['PRISM_BYOK_ALLOWLIST'], 'is read only with PRISM_BYOK_KEY');
    return undefined;
  }
  if (e.RELAY_PROFILE !== 'production') {
    throw new ConfigError(['PRISM_BYOK_KEY'], 'requires RELAY_PROFILE=production');
  }
  let input: unknown;
  try {
    input = JSON.parse(raw ?? '');
  } catch {
    throw new ConfigError(['PRISM_BYOK_ALLOWLIST'], 'must be a JSON provider allowlist');
  }
  const allowlist = ProviderAllowlist.safeParse(input);
  if (!allowlist.success) {
    throw new ConfigError(['PRISM_BYOK_ALLOWLIST'], 'must be a JSON provider allowlist');
  }
  return {
    key,
    rpmLimit: e.PRISM_BYOK_RPM,
    monthlyBudgetMicros: BigInt(e.PRISM_BYOK_BUDGET_MICROS),
    allowlist: allowlist.data,
  };
}

function connectionConfig(e: z.infer<typeof PRISM_ENV_SCHEMA>) {
  if (e.RELAY_PROFILE !== 'production')
    throw new ConfigError(['RELAY_PROFILE'], 'provider connections require production');
  if (!e.PRISM_ADMIN_TOKEN)
    throw new ConfigError(['PRISM_ADMIN_TOKEN'], 'required for provider connections');
  let input: unknown;
  try {
    input = JSON.parse(e.PRISM_PROVIDER_ALLOWLIST ?? '');
  } catch {
    throw new ConfigError(['PRISM_PROVIDER_ALLOWLIST']);
  }
  const allowlist = ProviderAllowlist.safeParse(input);
  if (!allowlist.success) throw new ConfigError(['PRISM_PROVIDER_ALLOWLIST']);
  const keys = loadLocalKeks({
    kek: e.PRISM_PROVIDER_KEK,
    kekFile: e.PRISM_PROVIDER_KEK_FILE,
    previous: e.PRISM_PROVIDER_KEK_PREVIOUS,
  });
  if (!keys.ok)
    throw new ConfigError(
      keys.issues.map((issue) => issue.path.replace('RELAY_SECRETS', 'PRISM_PROVIDER')),
    );
  return {
    allowlist: allowlist.data,
    keks: keys.keks,
    adminToken: e.PRISM_ADMIN_TOKEN,
    runKey: { rpmLimit: e.PRISM_RUN_KEY_RPM, monthlyBudgetMicros: e.PRISM_RUN_KEY_BUDGET_MICROS },
  };
}

export type PrismConfig = ReturnType<typeof loadPrismConfig>;

const VERIFY_ENV_SCHEMA = z.object({
  // The showcase stack's host ports (compose.prism.yaml).
  PRISM_VERIFY_URL: z.url().default('http://127.0.0.1:8091'),
  PRISM_VERIFY_DIRECT_URL: z.url().default('http://127.0.0.1:9101/v1'),
  PRISM_DEMO_KEY: z.string().min(32),
  PRISM_ADMIN_TOKEN: z.string().min(32),
});

/** What `pnpm prism:verify` needs from the environment: the same demo key and admin token the stack was started with. */
export function loadVerifyConfig(env: Readonly<Record<string, string | undefined>> = process.env) {
  const parsed = VERIFY_ENV_SCHEMA.safeParse(env);
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((i) => i.path.join('.')));
  return {
    gatewayUrl: parsed.data.PRISM_VERIFY_URL.replace(/\/+$/, ''),
    directUrl: parsed.data.PRISM_VERIFY_DIRECT_URL.replace(/\/+$/, ''),
    demoKey: parsed.data.PRISM_DEMO_KEY,
    adminToken: parsed.data.PRISM_ADMIN_TOKEN,
  };
}

export type VerifyConfig = ReturnType<typeof loadVerifyConfig>;
