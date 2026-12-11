import { randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { hostname } from 'node:os';
import {
  embeddedV4Address,
  isMetadataAddress,
  parseDenyEntry,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from '@relay/clients';
import { z } from 'zod';
import {
  allowKey,
  EMBEDDINGS_ENV_SHAPE,
  embeddingsSettings,
  type EmbeddingsEnv,
  loadLocalKeks,
  type LocalKeks,
  OTLP_ENV_SHAPE,
  otelTarget,
  SENTRY_ENV_SHAPE,
  errorReportingConfig,
  sentryIssues,
  type ErrorReportingConfig,
  otlpIssues,
  type OtlpExport,
  resolveSecretFiles,
} from '@relay/clients';
import {
  flagOn,
  resolveProfile,
  resolveTenancy,
  type RelayProfile,
  type ResolvedFlag,
  type TenancyMode,
} from '@relay/contract';
import type { DatabasePoolConfig } from '@relay/db';
import type { NodeModels } from '@relay/engine';

const int = (min = 1, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
/** Compose passes an unset optional variable as `${X:-}`, an empty string: read it as unset. */
const optionalBlankIsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());
const url = z.url();
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The seeds hard-code http://localhost:9210 (pack/data/seed_workflows.json), so the forwarder listens there. */
export const SEED_LOOPBACK_PORT = 9210;

/** host:port with a DNS name, an IPv4 address or a bracketed IPv6 address, and a 1..65535 port. */
function isHostPort(entry: string): boolean {
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/.exec(entry);
  const port = Number(m?.[2]);
  // The guard compares against the URL parser's spelling, so an entry it can't parse is refused
  // here, as a config error naming the variable, rather than thrown later as a TypeError.
  return m !== null && port >= 1 && port <= 65_535 && URL.canParse(`http://${entry}`);
}

const ORG_ID = /^org_[a-z0-9_]{1,40}$/;

/** `org_<id>=host:port,host:port`: exact pairs, no wildcards or ranges (REQ-719). */
const ORG_EGRESS = z.string().transform((value, ctx) => {
  const at = value.indexOf('=');
  const orgId = value.slice(0, Math.max(at, 0)).trim();
  const entries = value
    .slice(at + 1)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  if (at === -1 || !ORG_ID.test(orgId) || entries.length === 0 || !entries.every(isHostPort)) {
    ctx.addIssue({
      code: 'custom',
      message:
        'must be an org id, =, then comma-separated host:port pairs, e.g. org_demo=world.internal:8080',
    });
    return z.NEVER;
  }
  return { orgId, entries };
});

/**
 * `org_<id>=<base url>,org_<id>=<base url>` (REQ-719 part three): an http(s) model base URL up to
 * `/v1`, with no credentials, query or fragment, and each org at most once.
 */
const ORG_AI_ROUTES = z.string().transform((value, ctx) => {
  const routes: { orgId: string; baseUrl: string }[] = [];
  for (const part of value.split(',').map((s) => s.trim())) {
    if (part === '') continue;
    const at = part.indexOf('=');
    const orgId = part.slice(0, Math.max(at, 0)).trim();
    const raw = part.slice(at + 1).trim();
    // A `;`, `=` or space is a mistyped list, and a bare `?` or `#` (which URL drops from search
    // and hash) would end up in front of every path the provider appends.
    const parsed = at === -1 || /[;=\s?#]/.test(raw) ? null : URL.parse(raw);
    if (
      !ORG_ID.test(orgId) ||
      parsed === null ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      routes.some((r) => r.orgId === orgId)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'must be comma-separated org_<id>=<http(s) base URL> pairs, each org once, no credentials or query, e.g. org_demo=http://model.internal:9212/v1',
      });
      return z.NEVER;
    }
    routes.push({ orgId, baseUrl: raw });
  }
  return routes;
});

// OpenRouter's provider routing fields Relay lets an operator set (REQ-288).
const PROVIDER_ROUTING = z.strictObject({
  only: z.array(z.string().min(1)).min(1).optional(),
  order: z.array(z.string().min(1)).min(1).optional(),
  ignore: z.array(z.string().min(1)).optional(),
  allow_fallbacks: z.boolean().optional(),
  require_parameters: z.boolean().optional(),
  data_collection: z.enum(['allow', 'deny']).optional(),
  zdr: z.boolean().optional(),
});
export type ProviderRouting = z.infer<typeof PROVIDER_ROUTING>;

// Node ids and workflow ids never hold a slash or whitespace, so the key splits one way.
const NODE_MODELS = z.record(z.string().regex(/^[^/\s]+\/[^/\s]+$/), z.string().trim().min(1));

// A blank optional variable means unset, as an uncommented `AI_SEED=` line in .env intends.
const blankIsUnset = (v: unknown): unknown =>
  typeof v === 'string' && v.trim() === '' ? undefined : v;

// The worker's rows of the SAD section 13 env schema. Nothing else reads process.env.

export const WORKER_ENV_SCHEMA = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    // graded or production; required with NODE_ENV=production, checked with the flags below (REQ-201).
    RELAY_PROFILE: z.string().optional(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: url.refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL'),
    // REQ-236: LISTEN needs a session, so behind a transaction-mode pooler point this at Postgres.
    DATABASE_LISTEN_URL: url
      .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL')
      .optional(),
    DATABASE_POOL_MAX: int(1, 50).default(10),
    DATABASE_STATEMENT_TIMEOUT_MS: int().default(5_000),
    DATABASE_IDLE_TX_TIMEOUT_MS: int().default(15_000),
    WORKER_ID: z.string().min(1).optional(),
    // 0 asks the OS for a free port, so tests can run several workers on one host.
    WORKER_METRICS_PORT: int(0, 65_535).default(9_464),
    // Loopback unless compose sets 0.0.0.0 inside its network; the port is never published.
    METRICS_HOST: z.string().min(1).default('127.0.0.1'),
    // Unset takes the profile's numbers (leaseNumbers); both run on the database clock.
    WORKER_LEASE_MS: int().optional(),
    WORKER_HEARTBEAT_MS: int().optional(),
    WORKER_POLL_MS: int().default(500),
    WORKER_CONCURRENCY: int().default(1),
    RELAY_WAKE_JITTER_MS: int(0, 50).default(0),
    RELAY_CLAIM_BATCH: int().default(1),
    // REQ-742: live leases one org may hold under the fair claim; unset means no cap.
    RELAY_FAIR_ORG_CAP: int(1, 2_147_483_647).optional(),
    // REQ-745: how many orgs relay_org_jobs_due names (multi only); 0 turns the gauge off.
    RELAY_ORG_DUE_TOP_N: int(0, 50).optional(),
    WORKER_DRAIN_MS: int().default(30_000),
    // REQ-215: how often a worker tries to seal finished audit rows; one wins the lock per pass.
    AUDIT_SEAL_MS: int(1_000, 3_600_000).default(10_000),
    MAX_RECLAIMS: int().default(10),
    ENGINE_MAX_STEPS_CEILING: int(51).default(1_000),
    MOCK_WORLD_URL: url
      .refine((v) => !v.endsWith('/'), 'must not end with /')
      .default('http://localhost:9210'),
    // REQ-585: email notifications to another host than the mock world, so a demo can take email
    // down alone. Unset sends them to MOCK_WORLD_URL, as before.
    NOTIFY_EMAIL_URL: z.preprocess(
      (v) => (v === '' ? undefined : v),
      url.refine((v) => !v.endsWith('/'), 'must not end with /').optional(),
    ),
    // REQ-545: sent as a bearer token on order_action calls only, so the mock world (TrustDesk's
    // refund review tool) can tell the gated node from any other step. Unset sends none.
    ORDER_ACTION_TOKEN: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(32).regex(/^\S+$/, 'must not contain whitespace').optional(),
    ),
    HTTP_TIMEOUT_MS: int().default(5_000),
    HTTP_MAX_RETRIES: int(0, 10).default(5),
    RETRY_BASE_MS: int().default(2_000),
    RETRY_CAP_MS: int().default(30_000),
    UPSTREAM_MAX_RESPONSE_BYTES: int().default(1_048_576),
    AI_PROVIDER: z.enum(['mock', 'direct', 'prism', 'recorded']).default('mock'),
    // REQ-551: the answers file `recorded` replays, and the file a direct worker records into.
    AI_RECORDINGS_FILE: z.preprocess(blankIsUnset, z.string().min(1).optional()),
    AI_RECORD_TO: z.preprocess(blankIsUnset, z.string().min(1).optional()),
    AI_BASE_URL: url.default('http://localhost:9001/v1'),
    // REQ-754: multi mode only, the mock model a tenant runs on when its plan has no operator key.
    AI_TENANT_MOCK_URL: z.preprocess(blankIsUnset, url.optional()),
    AI_MODEL: z.string().min(1),
    AI_API_KEY: z.string().min(1),
    AI_TIMEOUT_MS: int().default(15_000),
    AI_MAX_TOKENS: int().default(1_024),
    // REQ-288: OpenRouter's `provider` object, as JSON. Strict, so a misspelt key fails at start
    // instead of silently routing to a host the operator meant to exclude.
    AI_PROVIDER_ROUTING: z
      .string()
      .optional()
      .transform((v, ctx) => {
        if (v === undefined || v.trim() === '') return null;
        let raw: unknown;
        try {
          raw = JSON.parse(v);
        } catch {
          ctx.addIssue({ code: 'custom', message: 'must be a JSON object' });
          return z.NEVER;
        }
        const parsed = PROVIDER_ROUTING.safeParse(raw);
        if (!parsed.success) {
          ctx.addIssue({
            code: 'custom',
            // Key names aren't secret, so an unknown one is named; values never are.
            message: `must be OpenRouter's provider object (${parsed.error.issues
              .map((i) =>
                i.code === 'unrecognized_keys'
                  ? `unknown ${i.keys.join(', ')}`
                  : i.path.join('.') || i.code,
              )
              .join('; ')})`,
          });
          return z.NEVER;
        }
        return parsed.data;
      }),
    // REQ-288, D-590: `none` keeps a reasoning model a plain completion.
    AI_REASONING_EFFORT: z.preprocess(blankIsUnset, z.enum(REASONING_EFFORTS).optional()),
    AI_SEED: z.preprocess(
      blankIsUnset,
      z.coerce.number().int().min(0).max(2_147_483_647).optional(),
    ),
    // REQ-289: the models a node may be given beside AI_MODEL, comma-separated.
    AI_MODEL_ALLOWLIST: z.preprocess(
      blankIsUnset,
      z
        .string()
        .transform((v) =>
          v
            .split(',')
            .map((m) => m.trim())
            .filter((m) => m !== ''),
        )
        .refine((list) => list.length > 0, 'must name at least one model')
        .optional(),
    ),
    // REQ-289: `{"workflow_id/node_id": "model"}`. Read only with RELAY_AI_NODE_MODELS on.
    AI_NODE_MODELS: z.preprocess(
      blankIsUnset,
      z
        .string()
        .transform((v, ctx) => {
          let raw: unknown;
          try {
            raw = JSON.parse(v);
          } catch {
            ctx.addIssue({ code: 'custom', message: 'must be a JSON object' });
            return z.NEVER;
          }
          const parsed = NODE_MODELS.safeParse(raw);
          if (!parsed.success) {
            ctx.addIssue({
              code: 'custom',
              message:
                'must map "workflow_id/node_id" to a model name, e.g. {"wf_triage/classify": "gpt-6-luna"}',
            });
            return z.NEVER;
          }
          return new Map(Object.entries(parsed.data));
        })
        .optional(),
    ),
    OTEL_ENABLED: bool.default(false),
    // REQ-377: prompts and answers on ai.complete spans, the GenAI instrumentations' own switch.
    OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: bool.default(false),
    // OTLP export: endpoint, headers, timeout, sampler and resource attributes (REQ-274, D-330),
    // and the hosted backend presets (REQ-474, D-1770).
    ...OTLP_ENV_SHAPE,
    // Error reporting to Sentry, off unless SENTRY_DSN is set (REQ-474, D-1772).
    ...SENTRY_ENV_SHAPE,
    // Compose only (D-016): pipe 127.0.0.1:9210 to this host:port for the seeds' localhost URLs.
    WORKER_LOOPBACK_TARGET: z
      .string()
      .regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, 'must be host:port, e.g. mock-world:9210')
      .refine((v) => {
        const port = Number(v.slice(v.lastIndexOf(':') + 1));
        return port >= 1 && port <= 65_535;
      }, 'port must be 1 to 65535')
      .optional(),
    // The secrets store's KEK (REQ-223, D-310), the same value the api has; read only with
    // RELAY_SECRETS on, to open the versions a step references.
    RELAY_SECRETS_KEK: z.string().min(1).optional(),
    RELAY_SECRETS_KEK_FILE: z.string().min(1).optional(),
    RELAY_SECRETS_KEK_PREVIOUS: z.string().optional(),
    RELAY_SECRETS_ORG_KEKS_FILE: z.string().min(1).optional(),
    // REQ-626: how send_email steps go out. none fails every send_email step permanently.
    RELAY_EMAIL_TRANSPORT: z.enum(['none', 'resend', 'smtp']).default('none'),
    // REQ-627: smtp://[user@]host[:port] or smtps://…; the password is the node's credential.
    RELAY_SMTP_URL: optionalBlankIsUnset(
      z.string().refine((v) => {
        const u = URL.parse(v);
        return (
          u !== null &&
          (u.protocol === 'smtp:' || u.protocol === 'smtps:') &&
          u.hostname !== '' &&
          u.password === '' &&
          (u.pathname === '' || u.pathname === '/') &&
          u.search === ''
        );
      }, 'must be smtp://[user@]host[:port] or smtps://…, with no password'),
    ),
    RELAY_SMTP_REQUIRE_TLS: bool.default(true),
    RELAY_SMTP_TIMEOUT_MS: int(1_000, 120_000).default(10_000),
    // The only sender a step can use, such as `Support <support@example.com>`.
    RELAY_EMAIL_FROM: optionalBlankIsUnset(
      z
        .string()
        .min(3)
        .max(320)
        .refine((v) => !/[\r\n]/.test(v) && v.includes('@'), 'must be one address on one line'),
    ),
    // The bearer key goes here, so only https, or http to a loopback test double.
    RELAY_RESEND_URL: url
      .refine((v) => {
        const u = new URL(v);
        return (
          u.protocol === 'https:' ||
          (u.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname.toLowerCase()))
        );
      }, 'must be https (http only on localhost, 127.0.0.1 or [::1])')
      .default('https://api.resend.com'),
    // REQ-463: the Resend api key or SMTP password email notification channels send with. A
    // channel belongs to the workspace, not to a step, so it has no credential reference of its own.
    RELAY_EMAIL_CHANNEL_CREDENTIAL: optionalBlankIsUnset(z.string().min(1).max(4_096)),
    RELAY_APPROVAL_LINK_SECRET: z.string().min(32).max(256).optional(),
    // The api's rule for the same variable: the console URL links are built on, nothing after it.
    RELAY_PUBLIC_URL: z
      .url({ protocol: /^https$/ })
      .refine((v) => {
        const u = new URL(v);
        return u.search === '' && u.hash === '';
      }, 'must have no query or fragment')
      .optional(),
    // REQ-462: the Teams bot's Entra app registration, which posts approval cards. Required and
    // used only with RELAY_TEAMS_APPROVALS on.
    RELAY_TEAMS_APP_ID: z.string().regex(GUID).optional(),
    RELAY_TEAMS_APP_PASSWORD: z.string().min(16).max(256).optional(),
    RELAY_TEAMS_TENANT_ID: z.string().regex(GUID).optional(),
    // Recipient domains a step may send to, comma-separated; empty allows any.
    RELAY_EMAIL_ALLOWED_DOMAINS: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s !== ''),
      ),
    // REQ-268: extra host:port pairs the SSRF guard lets through, comma-separated. The mock world
    // and the loopback forwarder are always on the list; anything else is an operator's choice.
    RELAY_SSRF_ALLOWLIST: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s !== ''),
      )
      .refine(
        (entries) => entries.every(isHostPort),
        'must be comma-separated host:port pairs, e.g. billing.internal:8443 or [fd00::5]:443',
      ),
    // REQ-764: host names, addresses or CIDRs outbound calls never reach, allowlisted or not, such
    // as the host's own public address. Applies in both modes.
    RELAY_SSRF_DENY: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== ''),
      )
      .refine(
        (entries) => entries.every((entry) => parseDenyEntry(entry) !== undefined),
        'must be comma-separated host names, addresses or CIDRs, e.g. db.internal,203.0.113.9,10.8.0.0/16',
      ),
    // REQ-719 part two: one org whose runs may reach these host:port pairs past the multi-mode
    // guard, as the demo org reaches the stack's own mocks. Multi mode only.
    RELAY_ORG_EGRESS_ALLOW: z.preprocess(blankIsUnset, ORG_EGRESS.optional()),
    // REQ-719 part three: orgs whose unrouted model steps go to their own model endpoint, set
    // by the operator, as the demo org's go to the scripted model. Multi mode only.
    RELAY_ORG_AI_BASE_URL: z.preprocess(blankIsUnset, ORG_AI_ROUTES.optional()),
    // Knowledge base embeddings (REQ-475): read only while RELAY_KNOWLEDGE_BASE is on.
    ...EMBEDDINGS_ENV_SHAPE,
  })
  .superRefine((env, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    // One connection per in-flight run plus one for the claim loop (SAD 13.1.5).
    if (env.DATABASE_POOL_MAX < env.WORKER_CONCURRENCY + 1) {
      issue('DATABASE_POOL_MAX', 'must be at least WORKER_CONCURRENCY + 1');
    }
    if (env.RELAY_CLAIM_BATCH > env.WORKER_CONCURRENCY) {
      issue('RELAY_CLAIM_BATCH', 'must be at most WORKER_CONCURRENCY');
    }
    if (env.RETRY_CAP_MS < env.RETRY_BASE_MS)
      issue('RETRY_CAP_MS', 'must be at least RETRY_BASE_MS');
    if (env.RELAY_EMAIL_TRANSPORT === 'smtp' && env.RELAY_SMTP_URL === undefined) {
      issue('RELAY_SMTP_URL', 'is required when RELAY_EMAIL_TRANSPORT is smtp');
    }
    if (
      env.RELAY_SMTP_URL !== undefined &&
      !env.RELAY_SMTP_REQUIRE_TLS &&
      // Read as the transport reads it, so the two never disagree on whether there's a user.
      URL.parse(env.RELAY_SMTP_URL)?.protocol === 'smtp:' &&
      URL.parse(env.RELAY_SMTP_URL)?.username !== ''
    ) {
      // AUTH over a connection that never upgraded sends the password in clear (REQ-627).
      issue(
        'RELAY_SMTP_REQUIRE_TLS',
        'must stay true while RELAY_SMTP_URL names a user over smtp://',
      );
    }
    if (
      env.RELAY_SMTP_URL !== undefined &&
      !percentDecodes(URL.parse(env.RELAY_SMTP_URL)?.username)
    ) {
      issue('RELAY_SMTP_URL', 'has a user name with a broken percent escape');
    }
    if (env.RELAY_EMAIL_TRANSPORT !== 'none' && env.RELAY_EMAIL_FROM === undefined) {
      issue('RELAY_EMAIL_FROM', 'is required when RELAY_EMAIL_TRANSPORT is not none');
    }
    if (env.AI_PROVIDER === 'direct' && env.AI_MODEL.endsWith('-latest')) {
      issue('AI_MODEL', 'must be a dated model id, not a -latest alias, with AI_PROVIDER=direct');
    } else if (env.AI_PROVIDER === 'direct' && floatingOpenRouterModel(env.AI_MODEL)) {
      issue(
        'AI_MODEL',
        'must name one model, not openrouter/auto, a ~ alias or a :free, :nitro or :floor variant',
      );
    }
    if (env.AI_PROVIDER === 'direct') {
      // Each allowed model is a model a node can call, so it meets AI_MODEL's own bar (REQ-289).
      const loose = (env.AI_MODEL_ALLOWLIST ?? []).find(
        (m) => m.endsWith('-latest') || floatingOpenRouterModel(m),
      );
      if (loose !== undefined) {
        issue('AI_MODEL_ALLOWLIST', `${loose} isn't one dated model, as AI_MODEL must be`);
      }
    }
    if (env.AI_NODE_MODELS !== undefined && env.AI_MODEL_ALLOWLIST !== undefined) {
      const allowed = new Set([env.AI_MODEL, ...env.AI_MODEL_ALLOWLIST]);
      for (const [node, model] of env.AI_NODE_MODELS) {
        // Fail closed at start: a typo here would otherwise send a model nobody vetted.
        if (!allowed.has(model)) {
          issue('AI_NODE_MODELS', `${node} names '${model}', which isn't in AI_MODEL_ALLOWLIST`);
        }
      }
    }
    if (env.AI_PROVIDER === 'recorded' && env.AI_RECORDINGS_FILE === undefined) {
      issue('AI_RECORDINGS_FILE', 'is required with AI_PROVIDER=recorded');
    }
    if (env.AI_PROVIDER !== 'recorded' && env.AI_RECORDINGS_FILE !== undefined) {
      issue('AI_RECORDINGS_FILE', 'needs AI_PROVIDER=recorded');
    }
    if (env.AI_PROVIDER !== 'direct' && env.AI_RECORD_TO !== undefined) {
      issue('AI_RECORD_TO', 'needs AI_PROVIDER=direct');
    }
    // Prism-lite answers 400 to fields its hold doesn't cover, and the mock ignores them (REQ-288).
    if (env.AI_PROVIDER !== 'direct') {
      for (const [key, set] of [
        ['AI_PROVIDER_ROUTING', env.AI_PROVIDER_ROUTING !== null],
        ['AI_REASONING_EFFORT', env.AI_REASONING_EFFORT !== undefined],
        ['AI_SEED', env.AI_SEED !== undefined],
      ] as const) {
        if (set) issue(key, 'needs AI_PROVIDER=direct');
      }
    } else if (
      env.AI_PROVIDER_ROUTING !== null &&
      // A bad URL is already reported against AI_BASE_URL; parsing it here would throw.
      URL.canParse(env.AI_BASE_URL) &&
      // A trailing dot is the same host, so it must not refuse a correct URL.
      new URL(env.AI_BASE_URL).hostname.replace(/\.$/, '') !== 'openrouter.ai'
    ) {
      // `provider` is OpenRouter's own field; OpenAI and others answer 400 to it on every call.
      issue('AI_PROVIDER_ROUTING', 'needs an openrouter.ai AI_BASE_URL');
    }
  });

/** Whether a URL's user name decodes; the transport decodes it the same way at startup. */
function percentDecodes(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  try {
    decodeURIComponent(raw);
    return true;
  } catch {
    return false;
  }
}

/** OpenRouter's auto router, `~` floating aliases and routing variants all pick the model per call. */
function floatingOpenRouterModel(model: string): boolean {
  const m = model.toLowerCase();
  return m === 'openrouter/auto' || m.startsWith('~') || /:(free|nitro|floor)$/.test(m);
}

export type LogLevel = z.infer<typeof WORKER_ENV_SCHEMA>['LOG_LEVEL'];
type WorkerEnv = z.infer<typeof WORKER_ENV_SCHEMA>;

export interface WorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly profile: RelayProfile;
  /** Every registry flag this process reads, resolved for the profile (REQ-201). */
  readonly flags: readonly ResolvedFlag[];
  /** One org or many on this install (REQ-701); single unless RELAY_TENANCY=multi. */
  readonly tenancy: TenancyMode;
  readonly workerId: string;
  readonly log: { readonly level: LogLevel; readonly workerId: string };
  readonly database: DatabasePoolConfig;
  readonly lease: {
    readonly owner: string;
    readonly leaseMs: number;
    readonly heartbeatMs: number;
    readonly beatTimeoutMs: number;
    readonly maxReclaims: number;
  };
  readonly runner: {
    readonly pollMs: number;
    readonly concurrency: number;
    readonly wakeJitterMs: number;
    readonly claimBatch: number;
    readonly drainMs: number;
    /** AUDIT_SEAL_MS: the audit sealer's interval (REQ-215). */
    readonly auditSealMs: number;
  };
  readonly metrics: { readonly host: string; readonly port: number };
  /**
   * Multi only (REQ-745): the queue-wait histogram, and the per-org due-work gauge for this many
   * orgs (0: no gauge). Null under single, which exports nothing new.
   */
  readonly fairShareMetrics: { readonly orgDueTopN: number } | null;
  readonly engine: {
    readonly maxStepsCeiling: number;
    readonly maxAttempts: number;
    readonly retryBaseMs: number;
    readonly retryCapMs: number;
  };
  readonly mockWorld: {
    readonly baseUrl: string;
    /** ORDER_ACTION_TOKEN (REQ-545), or null. Never logged. */
    readonly orderActionToken: string | null;
    /** NOTIFY_EMAIL_URL (REQ-585): where email notifications go; null sends them to baseUrl. */
    readonly notifyEmailUrl: string | null;
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
  };
  readonly ai: {
    readonly provider: 'mock' | 'direct' | 'prism' | 'recorded';
    /** AI_RECORDINGS_FILE (REQ-551): the answers `recorded` replays; null otherwise. */
    readonly recordingsFile: string | null;
    /** AI_RECORD_TO (REQ-551): a direct worker appends each answer here; null when unset. */
    readonly recordTo: string | null;
    readonly baseUrl: string;
    /** AI_TENANT_MOCK_URL (REQ-754): multi mode's mock for tenants without the operator key. */
    readonly tenantMockUrl: string | null;
    /**
     * RELAY_ORG_AI_BASE_URL (REQ-719 part three): each listed org's unrouted model steps go to
     * its own endpoint, never with the operator's key. Empty unless set in multi mode.
     */
    readonly orgRoutes: readonly { readonly orgId: string; readonly baseUrl: string }[];
    readonly model: string;
    readonly apiKey: string;
    readonly timeoutMs: number;
    readonly maxTokens: number;
    readonly maxResponseBytes: number;
    /** AI_PROVIDER_ROUTING, AI_REASONING_EFFORT, AI_SEED (REQ-288): null when unset. */
    readonly routing: ProviderRouting | null;
    readonly reasoningEffort: ReasoningEffort | null;
    readonly seed: number | null;
    /** RELAY_AI_STRUCTURED_OUTPUT: send output_schema as response_format (REQ-428). */
    readonly structuredOutput: boolean;
    /** RELAY_AI_GATEWAY: send the step key and trace id with each call (REQ-419). */
    readonly stepHeaders: boolean;
    /** RELAY_AI_NODE_MODELS: per-node choices and their allowlist (REQ-289); null when off. */
    readonly nodeModels: NodeModels | null;
  };
  readonly otel: {
    readonly enabled: boolean;
    readonly endpoint: string;
    /** OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT (REQ-377): prompts and answers on spans. */
    readonly captureAiContent: boolean;
    /** Holds the exporter's auth headers: never log it. */
    readonly export: OtlpExport;
  };
  /** Sentry error reporting (REQ-474); null when SENTRY_DSN is unset. Holds the DSN: never log it. */
  readonly errors: ErrorReportingConfig | null;
  /** Set only in compose; null means no forwarder. */
  readonly loopbackTarget: { readonly host: string; readonly port: number } | null;
  /**
   * REQ-268: whether outbound http calls go through the guard and the host:port pairs it skips.
   * REQ-764: the names and ranges it always refuses; in multi mode allow is empty.
   */
  readonly ssrf: {
    readonly enabled: boolean;
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  };
  /**
   * REQ-719 part two: the one org whose runs reach `allow` (host:port keys, as the guard spells
   * them) past the multi-mode guard. Null unless RELAY_ORG_EGRESS_ALLOW is set in multi mode.
   */
  readonly orgEgress: {
    readonly orgId: string;
    readonly allow: readonly string[];
    /** The deployment's services as host:port; the exception refuses what they resolve to. */
    readonly services: readonly string[];
  } | null;
  /** The KEKs, set only when RELAY_SECRETS is on (REQ-223). Never logged. */
  readonly secrets: LocalKeks | null;
  /** RELAY_EMAIL_APPROVALS (REQ-464): signs Approve and Reject links into approval emails. */
  readonly approvalLinks: { readonly secret: string; readonly publicUrl: string } | null;
  /** Set only when RELAY_TEAMS_APPROVALS is on (REQ-462). The password is never logged. */
  readonly teams: {
    readonly appId: string;
    readonly appPassword: string;
    readonly tenantId: string;
  } | null;
  /**
   * Set only when RELAY_KNOWLEDGE_BASE is on: how a retrieve step embeds its query (REQ-475). The
   * model must be the api's, which filled the bases. The key is never logged.
   */
  readonly embeddings: EmbeddingsEnv | null;
  /** REQ-626: send_email's transport, sender and recipient domains. */
  readonly email: {
    readonly transport: 'none' | 'resend' | 'smtp';
    readonly from: string | null;
    readonly resendUrl: string;
    readonly smtp: {
      readonly url: string | null;
      readonly requireTls: boolean;
      readonly timeoutMs: number;
    };
    readonly allowedDomains: readonly string[];
    /** REQ-463: what email channels send with; null sends with none. Never logged. */
    readonly channelCredential: string | null;
  };
  /** RELAY_ENFORCE_LIMITS: AI steps get the run's remaining max_ai_tokens (REQ-234). */
  readonly enforceLimits: boolean;
  /** RELAY_COST_LEDGER: each AI model call is recorded with its cost (REQ-281). */
  readonly costLedger: boolean;
  /** RELAY_AI_BUDGETS: each AI step holds the most it can cost against the budgets (REQ-417). */
  readonly aiBudgets: boolean;
  /** RELAY_RETRY_POLICIES: a failed attempt retries by its run's pinned node policy (REQ-584). */
  readonly retryPolicies: boolean;
  /** RELAY_CONCURRENCY_KEYS: the claim keeps each concurrency key under its limit (REQ-264). */
  readonly concurrencyKeys: boolean;
  /** RELAY_THROTTLE_KEYS: the keyed claim also holds each throttle key to its starts per window (REQ-266). */
  readonly throttleKeys: boolean;
  /** RELAY_FAIR_CLAIM on: the claim shares workers across orgs (REQ-742); null claims as before. */
  readonly fairClaim: { readonly orgCap: number | null; readonly planCaps: boolean } | null;
  /** RELAY_NOTIFY_WAKE on: the LISTEN session's connection (REQ-236); null polls only. */
  readonly notifyWake: {
    readonly connectionString: string;
    readonly applicationName: string;
  } | null;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  constructor(
    readonly variables: readonly string[],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * The lease TTL and heartbeat in force (REQ-575, D-1691). Graded keeps D-025's 20 s and 5 s;
 * production takes over a dead worker's runs in about 10 s (E-026). Either variable overrides,
 * and an unset heartbeat is a quarter of the lease, so it lands about three times per lease.
 */
export function leaseNumbers(
  profile: RelayProfile,
  env: {
    readonly WORKER_LEASE_MS?: number | undefined;
    readonly WORKER_HEARTBEAT_MS?: number | undefined;
  },
): { readonly leaseMs: number; readonly heartbeatMs: number } {
  const leaseMs = env.WORKER_LEASE_MS ?? (profile === 'graded' ? 20_000 : 10_000);
  return { leaseMs, heartbeatMs: env.WORKER_HEARTBEAT_MS ?? Math.max(1, Math.floor(leaseMs / 4)) };
}

/** Parses the worker's env once at startup; a bad value throws naming the variable (REQ-070). */
export function loadWorkerConfig(
  rawEnv: Readonly<Record<string, string | undefined>>,
  readFile?: (path: string) => string,
): WorkerConfig {
  // The model key and the order_action token may come from files, as AI_API_KEY_FILE and
  // ORDER_ACTION_TOKEN_FILE (REQ-276, D-409).
  const files = resolveSecretFiles(
    rawEnv,
    [
      'AI_API_KEY',
      'ORDER_ACTION_TOKEN',
      'RELAY_APPROVAL_LINK_SECRET',
      'RELAY_TEAMS_APP_PASSWORD',
      'EMBEDDINGS_API_KEY',
    ],
    readFile,
  );
  const env = files.env;
  const parsed = WORKER_ENV_SCHEMA.safeParse(env);
  // The registry reads the raw env, so a flag's source (default or env) is known.
  const profile = resolveProfile(env, 'worker');
  const keks =
    parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_SECRETS')
      ? loadLocalKeks({
          kek: parsed.data.RELAY_SECRETS_KEK,
          kekFile: parsed.data.RELAY_SECRETS_KEK_FILE,
          previous: parsed.data.RELAY_SECRETS_KEK_PREVIOUS,
          orgKeksFile: parsed.data.RELAY_SECRETS_ORG_KEKS_FILE,
        })
      : null;
  const lease = parsed.success && profile.ok ? leaseNumbers(profile.profile, parsed.data) : null;
  const tenancy = profile.ok ? resolveTenancy(env, profile.profile) : null;
  const multi = tenancy?.ok === true && tenancy.mode === 'multi';
  // One message lists every problem, schema and profile alike. Messages name the variable and
  // the rule, never the value, so a token can't reach stderr.
  const issues = [
    ...(parsed.success
      ? []
      : parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))),
    ...(profile.ok ? [] : profile.issues),
    ...(tenancy === null || tenancy.ok ? [] : tenancy.issues),
    // Tenants' steps must not reach the platform's own network, and sign-up mail must go out
    // (REQ-701, D-2001, REQ-764).
    ...(multi && profile.ok && !flagOn(profile.flags, 'RELAY_SSRF_GUARD')
      ? [{ path: 'RELAY_SSRF_GUARD', message: 'must be on with RELAY_TENANCY=multi' }]
      : []),
    ...(multi && parsed.success && parsed.data.RELAY_EMAIL_TRANSPORT === 'none'
      ? [{ path: 'RELAY_EMAIL_TRANSPORT', message: 'must name a sender with RELAY_TENANCY=multi' }]
      : []),
    ...(parsed.success &&
    tenancy?.ok === true &&
    !multi &&
    parsed.data.RELAY_ORG_DUE_TOP_N !== undefined
      ? [{ path: 'RELAY_ORG_DUE_TOP_N', message: 'needs RELAY_TENANCY=multi' }]
      : []),
    ...(lease !== null && lease.heartbeatMs >= lease.leaseMs / 2
      ? [{ path: 'WORKER_HEARTBEAT_MS', message: 'must be below WORKER_LEASE_MS / 2' }]
      : []),
    ...files.issues,
    ...(keks !== null && !keks.ok ? keks.issues : []),
    // Delivery opens each endpoint's sealed signing secret (REQ-237).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_WEBHOOKS') &&
    !flagOn(profile.flags, 'RELAY_SECRETS')
      ? [{ path: 'RELAY_WEBHOOKS', message: 'needs RELAY_SECRETS=true' }]
      : []),
    // Connection credentials are sealed under the secrets store's workspace key (REQ-460).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_CONNECTIONS') &&
    !flagOn(profile.flags, 'RELAY_SECRETS')
      ? [{ path: 'RELAY_CONNECTIONS', message: 'needs RELAY_SECRETS=true' }]
      : []),
    // An MCP call's url and token come from its pinned connection (REQ-470).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_MCP_CLIENT') &&
    !flagOn(profile.flags, 'RELAY_CONNECTIONS')
      ? [{ path: 'RELAY_MCP_CLIENT', message: 'needs RELAY_CONNECTIONS=true' }]
      : []),
    // A hold is dropped when the ledger books the real cost (REQ-417); without it spend never counts.
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_BUDGETS') &&
    !flagOn(profile.flags, 'RELAY_COST_LEDGER')
      ? [{ path: 'RELAY_AI_BUDGETS', message: 'needs RELAY_COST_LEDGER=true' }]
      : []),
    // Only the keyed claim counts starts, and it runs only with concurrency keys on (REQ-266).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_THROTTLE_KEYS') &&
    !flagOn(profile.flags, 'RELAY_CONCURRENCY_KEYS')
      ? [{ path: 'RELAY_THROTTLE_KEYS', message: 'needs RELAY_CONCURRENCY_KEYS=true' }]
      : []),
    // The fair claim is its own statement, one job per transaction; it doesn't apply concurrency
    // keys or take batches (REQ-742, D-2015).
    ...(parsed.success &&
    profile.ok &&
    parsed.data.RELAY_FAIR_ORG_CAP !== undefined &&
    !flagOn(profile.flags, 'RELAY_FAIR_CLAIM')
      ? [{ path: 'RELAY_FAIR_ORG_CAP', message: 'needs RELAY_FAIR_CLAIM=true' }]
      : []),
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_FAIR_CLAIM') &&
    flagOn(profile.flags, 'RELAY_CONCURRENCY_KEYS')
      ? [{ path: 'RELAY_FAIR_CLAIM', message: 'cannot be combined with RELAY_CONCURRENCY_KEYS' }]
      : []),
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_FAIR_CLAIM') &&
    parsed.data.RELAY_CLAIM_BATCH > 1
      ? [{ path: 'RELAY_FAIR_CLAIM', message: 'cannot be combined with RELAY_CLAIM_BATCH above 1' }]
      : []),
    // The bot posts approval cards as a delivery (REQ-462 part two).
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_TEAMS_APPROVALS')
      ? [
          ...(['RELAY_TEAMS_APP_ID', 'RELAY_TEAMS_APP_PASSWORD', 'RELAY_TEAMS_TENANT_ID'] as const)
            .filter((name) => parsed.data[name] === undefined)
            .map((name) => ({
              path: name,
              message: 'is required when RELAY_TEAMS_APPROVALS=true',
            })),
          ...(flagOn(profile.flags, 'RELAY_WEBHOOKS')
            ? []
            : [{ path: 'RELAY_TEAMS_APPROVALS', message: 'needs RELAY_WEBHOOKS=true' }]),
        ]
      : []),
    // REQ-754: a tenant's run on the operator's key must reach the ledger the usage meter counts.
    ...(multi &&
    profile.ok &&
    parsed.success &&
    (parsed.data.AI_PROVIDER === 'direct' || parsed.data.AI_PROVIDER === 'prism') &&
    !flagOn(profile.flags, 'RELAY_COST_LEDGER')
      ? [
          {
            path: 'RELAY_COST_LEDGER',
            message: 'must be on with RELAY_TENANCY=multi and AI_PROVIDER=direct or prism',
          },
        ]
      : []),
    // Only a multi-mode worker with a real key builds the policy that uses it; elsewhere it'd sit unused.
    ...(parsed.success &&
    parsed.data.AI_TENANT_MOCK_URL !== undefined &&
    !(multi && (parsed.data.AI_PROVIDER === 'direct' || parsed.data.AI_PROVIDER === 'prism'))
      ? [
          {
            path: 'AI_TENANT_MOCK_URL',
            message: 'needs RELAY_TENANCY=multi and AI_PROVIDER=direct or prism',
          },
        ]
      : []),
    // REQ-764: tenants share the worker, so multi mode has no allowlisted path either; the guard
    // itself is required above with the REQ-701 checks.
    ...(multi && parsed.success && parsed.data.RELAY_SSRF_ALLOWLIST.length > 0
      ? [{ path: 'RELAY_SSRF_ALLOWLIST', message: 'must be empty with RELAY_TENANCY=multi' }]
      : []),
    // REQ-719 part three: operator routing of an org's model is multi mode's, and makes live calls.
    ...(parsed.success && profile.ok && parsed.data.RELAY_ORG_AI_BASE_URL !== undefined
      ? orgAiRouteIssues(parsed.data, profile.profile, multi)
      : []),
    // REQ-719: the org exception is multi mode's; single mode has RELAY_SSRF_ALLOWLIST.
    ...(parsed.success && profile.ok && parsed.data.RELAY_ORG_EGRESS_ALLOW !== undefined
      ? orgEgressIssues(parsed.data, profile.profile, multi)
      : []),
    // Receivers' URLs are user input: never send to them without the SSRF guard (REQ-268).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_WEBHOOKS') &&
    !flagOn(profile.flags, 'RELAY_SSRF_GUARD')
      ? [{ path: 'RELAY_WEBHOOKS', message: 'needs RELAY_SSRF_GUARD=true' }]
      : []),
    // Approval emails carry links only when the worker can sign them and say where they go (REQ-464).
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_EMAIL_APPROVALS')
      ? (['RELAY_APPROVAL_LINK_SECRET', 'RELAY_PUBLIC_URL'] as const)
          .filter((name) => parsed.data[name] === undefined)
          .map((name) => ({ path: name, message: 'is required when RELAY_EMAIL_APPROVALS=true' }))
      : []),
    ...(parsed.success ? otlpIssues(parsed.data) : []),
    ...(parsed.success ? sentryIssues(parsed.data) : []),
    // Prism-lite refuses fields it doesn't hold budget for and the mock ignores them, so only the
    // direct provider may send response_format (REQ-428).
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_STRUCTURED_OUTPUT') &&
    parsed.data.AI_PROVIDER !== 'direct'
      ? [{ path: 'RELAY_AI_STRUCTURED_OUTPUT', message: 'needs AI_PROVIDER=direct' }]
      : []),
    // REQ-289: settings that do nothing without the flag fail loudly instead of being ignored.
    ...(parsed.success && profile.ok && !flagOn(profile.flags, 'RELAY_AI_NODE_MODELS')
      ? (['AI_MODEL_ALLOWLIST', 'AI_NODE_MODELS'] as const)
          .filter((key) => parsed.data[key] !== undefined)
          .map((path) => ({ path, message: 'needs RELAY_AI_NODE_MODELS=true' }))
      : []),
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_NODE_MODELS') &&
    parsed.data.AI_MODEL_ALLOWLIST === undefined
      ? [{ path: 'AI_MODEL_ALLOWLIST', message: 'is required with RELAY_AI_NODE_MODELS=true' }]
      : []),
    // ADR-0006: the flag and the provider label must agree, so a half-set pair fails loudly.
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_GATEWAY') &&
    parsed.data.AI_PROVIDER !== 'prism'
      ? [{ path: 'RELAY_AI_GATEWAY', message: 'needs AI_PROVIDER=prism' }]
      : []),
    // REQ-377: prompt text on spans leaves the database's retention and access rules, so it is a
    // production choice made with tracing on, never a silent no-op or a graded default.
    ...(parsed.success &&
    profile.ok &&
    parsed.data.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT &&
    profile.profile === 'graded'
      ? [
          {
            path: 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT',
            message: 'is refused under the graded profile',
          },
        ]
      : []),
    ...(parsed.success &&
    parsed.data.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT &&
    !parsed.data.OTEL_ENABLED
      ? [
          {
            path: 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT',
            message: 'needs OTEL_ENABLED=true',
          },
        ]
      : []),
    // Graded answers come from the pack's mock; replayed answers would change what it grades (REQ-551).
    ...(parsed.success &&
    profile.ok &&
    profile.profile === 'graded' &&
    parsed.data.AI_PROVIDER === 'recorded'
      ? [{ path: 'AI_PROVIDER', message: 'recorded is refused under the graded profile' }]
      : []),
    ...(parsed.success &&
    profile.ok &&
    profile.profile === 'graded' &&
    parsed.data.AI_RECORD_TO !== undefined
      ? [{ path: 'AI_RECORD_TO', message: 'is refused under the graded profile' }]
      : []),
    // A replay costs nothing, so booking its recorded usage would show spend that never happened.
    ...(parsed.success &&
    profile.ok &&
    parsed.data.AI_PROVIDER === 'recorded' &&
    flagOn(profile.flags, 'RELAY_COST_LEDGER')
      ? [{ path: 'RELAY_COST_LEDGER', message: 'is refused with AI_PROVIDER=recorded' }]
      : []),
    ...(parsed.success &&
    profile.ok &&
    profile.profile === 'production' &&
    parsed.data.AI_PROVIDER === 'prism' &&
    !flagOn(profile.flags, 'RELAY_AI_GATEWAY')
      ? [{ path: 'AI_PROVIDER', message: 'prism needs RELAY_AI_GATEWAY=true under production' }]
      : []),
    // Stray EMBEDDINGS_* values are inert with the flag off, as on the api.
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_KNOWLEDGE_BASE')
      ? embeddingIssuesOf(parsed.data)
      : []),
  ];
  if (!parsed.success || !profile.ok || issues.length > 0) {
    const lines = issues.map((i) => `${i.path}: ${i.message}`);
    throw new ConfigError(
      [...new Set(issues.map((i) => i.path))],
      `invalid worker config\n  ${lines.join('\n  ')}`,
    );
  }
  const e = parsed.data;
  const workerId =
    e.WORKER_ID ?? `${hostname()}:${String(process.pid)}:${randomBytes(3).toString('hex')}`;
  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    profile: profile.profile,
    flags: profile.flags,
    tenancy: multi ? 'multi' : 'single',
    enforceLimits: flagOn(profile.flags, 'RELAY_ENFORCE_LIMITS'),
    costLedger: flagOn(profile.flags, 'RELAY_COST_LEDGER'),
    aiBudgets: flagOn(profile.flags, 'RELAY_AI_BUDGETS'),
    retryPolicies: flagOn(profile.flags, 'RELAY_RETRY_POLICIES'),
    concurrencyKeys: flagOn(profile.flags, 'RELAY_CONCURRENCY_KEYS'),
    throttleKeys: flagOn(profile.flags, 'RELAY_THROTTLE_KEYS'),
    fairClaim: flagOn(profile.flags, 'RELAY_FAIR_CLAIM')
      ? // Plan limits hold only in multi mode (REQ-752), so only there is the plan's cap read.
        { orgCap: e.RELAY_FAIR_ORG_CAP ?? null, planCaps: multi }
      : null,
    notifyWake: flagOn(profile.flags, 'RELAY_NOTIFY_WAKE')
      ? {
          connectionString: e.DATABASE_LISTEN_URL ?? e.DATABASE_URL,
          applicationName: `relay-worker-listen:${workerId}`,
        }
      : null,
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
      ...leaseNumbers(profile.profile, e),
      beatTimeoutMs: Math.min(
        leaseNumbers(profile.profile, e).heartbeatMs,
        e.DATABASE_STATEMENT_TIMEOUT_MS,
      ),
      maxReclaims: e.MAX_RECLAIMS,
    },
    runner: {
      pollMs: e.WORKER_POLL_MS,
      concurrency: e.WORKER_CONCURRENCY,
      wakeJitterMs: e.RELAY_WAKE_JITTER_MS,
      claimBatch: e.RELAY_CLAIM_BATCH,
      drainMs: e.WORKER_DRAIN_MS,
      auditSealMs: e.AUDIT_SEAL_MS,
    },
    metrics: { host: e.METRICS_HOST, port: e.WORKER_METRICS_PORT },
    fairShareMetrics: multi ? { orgDueTopN: e.RELAY_ORG_DUE_TOP_N ?? 10 } : null,
    engine: {
      maxStepsCeiling: e.ENGINE_MAX_STEPS_CEILING,
      maxAttempts: e.HTTP_MAX_RETRIES + 1,
      retryBaseMs: e.RETRY_BASE_MS,
      retryCapMs: e.RETRY_CAP_MS,
    },
    mockWorld: {
      baseUrl: e.MOCK_WORLD_URL,
      orderActionToken: e.ORDER_ACTION_TOKEN ?? null,
      notifyEmailUrl: e.NOTIFY_EMAIL_URL ?? null,
      timeoutMs: e.HTTP_TIMEOUT_MS,
      maxResponseBytes: e.UPSTREAM_MAX_RESPONSE_BYTES,
    },
    ai: {
      provider: e.AI_PROVIDER,
      recordingsFile: e.AI_RECORDINGS_FILE ?? null,
      recordTo: e.AI_RECORD_TO ?? null,
      baseUrl: e.AI_BASE_URL,
      tenantMockUrl: e.AI_TENANT_MOCK_URL ?? null,
      orgRoutes: multi ? (e.RELAY_ORG_AI_BASE_URL ?? []) : [],
      model: e.AI_MODEL,
      apiKey: e.AI_API_KEY,
      timeoutMs: e.AI_TIMEOUT_MS,
      maxTokens: e.AI_MAX_TOKENS,
      maxResponseBytes: e.UPSTREAM_MAX_RESPONSE_BYTES,
      routing: e.AI_PROVIDER_ROUTING,
      reasoningEffort: e.AI_REASONING_EFFORT ?? null,
      seed: e.AI_SEED ?? null,
      structuredOutput: flagOn(profile.flags, 'RELAY_AI_STRUCTURED_OUTPUT'),
      stepHeaders: flagOn(profile.flags, 'RELAY_AI_GATEWAY'),
      nodeModels: flagOn(profile.flags, 'RELAY_AI_NODE_MODELS')
        ? {
            byNode: e.AI_NODE_MODELS ?? new Map<string, string>(),
            allowed: new Set([e.AI_MODEL, ...(e.AI_MODEL_ALLOWLIST ?? [])]),
          }
        : null,
    },
    otel: {
      enabled: e.OTEL_ENABLED,
      ...otelTarget(e),
      captureAiContent: e.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT,
    },
    errors: errorReportingConfig(e, profile.profile),
    loopbackTarget: toTarget(e.WORKER_LOOPBACK_TARGET),
    ssrf: {
      enabled: flagOn(profile.flags, 'RELAY_SSRF_GUARD'),
      allow: multi
        ? []
        : ssrfAllowlist(
            e.MOCK_WORLD_URL,
            e.WORKER_LOOPBACK_TARGET !== undefined,
            e.RELAY_SSRF_ALLOWLIST,
            e.NOTIFY_EMAIL_URL,
          ),
      deny: ssrfDenylist(multi ? 'multi' : 'single', e.RELAY_SSRF_DENY, [
        e.MOCK_WORLD_URL,
        e.NOTIFY_EMAIL_URL,
        ...protectedServiceUrls(e),
      ]),
    },
    orgEgress:
      multi && e.RELAY_ORG_EGRESS_ALLOW !== undefined
        ? {
            orgId: e.RELAY_ORG_EGRESS_ALLOW.orgId,
            allow: hostPortKeys(e.RELAY_ORG_EGRESS_ALLOW.entries),
            services: serviceKeys(e),
          }
        : null,
    secrets: keks?.ok === true ? keks.keks : null,
    email: {
      transport: e.RELAY_EMAIL_TRANSPORT,
      from: e.RELAY_EMAIL_FROM ?? null,
      resendUrl: e.RELAY_RESEND_URL,
      smtp: {
        url: e.RELAY_SMTP_URL ?? null,
        requireTls: e.RELAY_SMTP_REQUIRE_TLS,
        timeoutMs: e.RELAY_SMTP_TIMEOUT_MS,
      },
      allowedDomains: e.RELAY_EMAIL_ALLOWED_DOMAINS,
      channelCredential: e.RELAY_EMAIL_CHANNEL_CREDENTIAL ?? null,
    },
    approvalLinks:
      flagOn(profile.flags, 'RELAY_EMAIL_APPROVALS') &&
      e.RELAY_APPROVAL_LINK_SECRET !== undefined &&
      e.RELAY_PUBLIC_URL !== undefined
        ? {
            secret: e.RELAY_APPROVAL_LINK_SECRET,
            // The console route is appended, so a trailing slash or none reads the same.
            publicUrl: e.RELAY_PUBLIC_URL.replace(/\/+$/, ''),
          }
        : null,
    teams:
      flagOn(profile.flags, 'RELAY_TEAMS_APPROVALS') &&
      e.RELAY_TEAMS_APP_ID !== undefined &&
      e.RELAY_TEAMS_APP_PASSWORD !== undefined &&
      e.RELAY_TEAMS_TENANT_ID !== undefined
        ? {
            appId: e.RELAY_TEAMS_APP_ID.toLowerCase(),
            appPassword: e.RELAY_TEAMS_APP_PASSWORD,
            tenantId: e.RELAY_TEAMS_TENANT_ID.toLowerCase(),
          }
        : null,
    embeddings: flagOn(profile.flags, 'RELAY_KNOWLEDGE_BASE') ? embeddingsOf(e) : null,
  });
}

/** Knowledge base embeddings (REQ-475): checked only with the flag on, as the api checks them. */
function embeddingIssuesOf(e: WorkerEnv): { path: string; message: string }[] {
  const res = embeddingsSettings(e);
  return res.ok ? [] : res.issues;
}

function embeddingsOf(e: WorkerEnv): EmbeddingsEnv | null {
  const res = embeddingsSettings(e);
  return res.ok ? res.env : null;
}

/**
 * The mock world's own host:port, the forwarder as `localhost:9210` (the seeds' spelling, D-175),
 * then the operator's extras. Only that one spelling: `127.0.0.1:9210` is still checked, so the
 * mock world by address is refused even in compose. Each extra goes through the URL parser, as a
 * request URL does, so `[fd00:0::5]:443` or `010.0.0.5:80` lands on the key the guard builds.
 * Sorted and deduplicated, so the startup log reads the same each time.
 */
export function ssrfAllowlist(
  mockWorldUrl: string,
  forwarder: boolean,
  extra: readonly string[],
  notifyEmailUrl?: string,
): readonly string[] {
  const keyOf = (u: URL): string => allowKey(u.hostname, u.port, u.protocol);
  const entries = [keyOf(new URL(mockWorldUrl))];
  // The email host stands in for the mock world's email route, so it is trusted the same way.
  if (notifyEmailUrl !== undefined) entries.push(keyOf(new URL(notifyEmailUrl)));
  // An entry for port 80 parses to an empty port, which allowKey fills back in.
  for (const entry of extra) entries.push(keyOf(new URL(`http://${entry}`)));
  if (forwarder) entries.push(`localhost:${String(SEED_LOOPBACK_PORT)}`);
  return [...new Set(entries)].sort();
}

// Metadata endpoints by name. Their addresses are link-local or reserved and already blocked;
// refusing the names too keeps a resolver that maps them elsewhere from mattering.
export const METADATA_HOSTS: readonly string[] = [
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
];

/**
 * REQ-764: what the guard always refuses. Operator entries apply in both modes; in multi mode the
 * hosts of the deployment's own services join them, since a tenant's step must never reach the
 * database, the mock world, the model gateway, the mail relay or the trace collector.
 */
export function ssrfDenylist(
  tenancy: TenancyMode,
  extra: readonly string[],
  serviceUrls: readonly (string | undefined)[],
): readonly string[] {
  const entries = extra.map((entry) => entry.toLowerCase());
  if (tenancy === 'multi') {
    entries.push(...METADATA_HOSTS);
    for (const raw of serviceUrls) {
      const host = raw === undefined ? undefined : URL.parse(raw)?.hostname;
      // A libpq URL can name several hosts (db1,db2); each one is denied on its own.
      for (const one of (host ?? '').split(',')) {
        const name = one.trim().toLowerCase();
        // A wildcard bind (0.0.0.0, ::) names no host to deny; the ranges already cover it.
        if (name !== '' && name !== '0.0.0.0' && name !== '[::]') entries.push(name);
      }
    }
  }
  return [...new Set(entries)].sort();
}

/**
 * The deployment's own services that multi mode denies (REQ-764) and an org's egress exception
 * may never name (REQ-719). The mock world and the email relay are left out: they are the stack's
 * mocks, which the exception exists to reach, and multi mode denies them by name anyway.
 */
function protectedServiceUrls(e: WorkerEnv): readonly (string | undefined)[] {
  return [
    e.DATABASE_URL,
    e.DATABASE_LISTEN_URL,
    e.AI_BASE_URL,
    e.AI_TENANT_MOCK_URL,
    ...(e.RELAY_ORG_AI_BASE_URL ?? []).map((r) => r.baseUrl),
    e.RELAY_SMTP_URL,
    e.OTEL_EXPORTER_OTLP_ENDPOINT,
    e.WORKER_LOOPBACK_TARGET === undefined ? undefined : `http://${e.WORKER_LOOPBACK_TARGET}`,
    `http://${e.METRICS_HOST.includes(':') ? `[${e.METRICS_HOST}]` : e.METRICS_HOST}`,
  ];
}

// Ports a service URL leaves out, by scheme; a scheme not here keeps only an explicit port.
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  'postgres:': '5432',
  'postgresql:': '5432',
  'http:': '80',
  'https:': '443',
  // nodemailer's default for smtp:// without a port.
  'smtp:': '587',
  'smtps:': '465',
  'grpc:': '4317',
};

/** The protected services as `host:port`, for the exception to refuse by address (REQ-719). */
function serviceKeys(e: WorkerEnv): readonly string[] {
  const keys = new Set<string>();
  const add = (host: string, port: string | undefined) => {
    const h = host
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    // A wildcard bind isn't an address anything connects to.
    if (port !== undefined && h !== '' && h !== '0.0.0.0' && h !== '::') keys.add(`${h}:${port}`);
  };
  for (const raw of protectedServiceUrls(e)) {
    if (raw === undefined) continue;
    const scheme = /^([a-z][a-z0-9+.-]*:)\/\//i.exec(raw)?.[1]?.toLowerCase();
    if (scheme === undefined) continue;
    const fallback = DEFAULT_PORTS[scheme];
    // libpq lets one URL name several hosts (`db1:5433,db2`), which URL can't parse: split the
    // authority by hand so each host keeps its own port.
    const authority = raw.slice(scheme.length + 2).split(/[/?#]/)[0] ?? '';
    const hosts = authority.slice(authority.lastIndexOf('@') + 1);
    for (const part of hosts.split(',')) {
      const v6 = /^(\[[^\]]+\])(?::(\d+))?$/.exec(part);
      if (v6 !== null) add(v6[1] ?? '', v6[2] ?? fallback);
      else {
        const at = part.lastIndexOf(':');
        add(at < 0 ? part : part.slice(0, at), at < 0 ? fallback : part.slice(at + 1));
      }
    }
  }
  // The worker's own metrics listener on its real port; a wildcard bind answers on this
  // container's own name and on loopback.
  const metricsPort = String(e.WORKER_METRICS_PORT);
  const metrics = e.METRICS_HOST.toLowerCase();
  if (metrics === '0.0.0.0' || metrics === '::')
    for (const h of [hostname(), 'localhost', '127.0.0.1', '::1']) add(h, metricsPort);
  else add(metrics, metricsPort);
  return [...keys].sort();
}

/** host:port entries in the guard's key spelling, as the allowlist builds them; sorted, unique. */
function hostPortKeys(entries: readonly string[]): readonly string[] {
  const keys = entries.map((entry) => {
    const u = new URL(`http://${entry}`);
    return allowKey(u.hostname, u.port, u.protocol);
  });
  return [...new Set(keys)].sort();
}

/** REQ-719 part three: RELAY_ORG_AI_BASE_URL only in multi mode, never graded or recorded. */
function orgAiRouteIssues(
  e: WorkerEnv,
  profile: RelayProfile,
  multi: boolean,
): { path: string; message: string }[] {
  const path = 'RELAY_ORG_AI_BASE_URL';
  if (profile === 'graded') return [{ path, message: 'is refused under the graded profile' }];
  if (!multi) return [{ path, message: 'needs RELAY_TENANCY=multi' }];
  if (e.AI_PROVIDER === 'recorded')
    return [{ path, message: 'makes live calls, which AI_PROVIDER=recorded never does' }];
  return [];
}

/**
 * REQ-719: RELAY_ORG_EGRESS_ALLOW only in multi mode, never under graded, and never naming a host
 * the guard protects: a service host, a metadata name or address, or an operator deny entry.
 */
function orgEgressIssues(
  e: WorkerEnv,
  profile: RelayProfile,
  multi: boolean,
): { path: string; message: string }[] {
  const path = 'RELAY_ORG_EGRESS_ALLOW';
  if (profile === 'graded') return [{ path, message: 'is refused under the graded profile' }];
  if (!multi) return [{ path, message: 'needs RELAY_TENANCY=multi' }];
  const allow = e.RELAY_ORG_EGRESS_ALLOW;
  if (allow === undefined) return [];
  const names = new Set<string>();
  const nets = new BlockList();
  for (const entry of ssrfDenylist('multi', e.RELAY_SSRF_DENY, protectedServiceUrls(e))) {
    const parsed = parseDenyEntry(entry);
    if (parsed?.kind === 'host') names.add(parsed.host);
    else if (parsed?.kind === 'net') nets.addSubnet(parsed.net, parsed.prefix, parsed.family);
  }
  const isProtected = (key: string): boolean => {
    const host = key.slice(0, key.lastIndexOf(':')).replace(/\.$/, '');
    const family = isIP(host);
    if (family === 0) return names.has(host);
    if (isMetadataAddress(host)) return true;
    // Match the guard: a mapped or NAT64 address is checked as the IPv4 address it carries.
    const v4 = embeddedV4Address(host);
    return v4 !== undefined
      ? nets.check(v4, 'ipv4')
      : nets.check(host, family === 4 ? 'ipv4' : 'ipv6');
  };
  return hostPortKeys(allow.entries).some(isProtected)
    ? [{ path, message: 'must not name a host the SSRF guard protects (REQ-764)' }]
    : [];
}

function toTarget(value: string | undefined): WorkerConfig['loopbackTarget'] {
  if (value === undefined) return null;
  const at = value.lastIndexOf(':');
  return { host: value.slice(0, at), port: Number(value.slice(at + 1)) };
}

/** The process's own env: the only place outside tests that reads process.env (CODING_STANDARDS 4). */
export function loadWorkerConfigFromProcess(): WorkerConfig {
  return loadWorkerConfig(process.env);
}

/**
 * The `migrate` service reads DATABASE_URL, and the profile and RELAY_SEED_DEMO to decide whether
 * to publish the pack's demo workflows (SAD 13 deployment view). Empty counts as unset, as compose
 * passes `${VAR:-}` through.
 */
const unsetIfEmpty = (v: unknown): unknown => (v === '' ? undefined : v);
export const MIGRATE_ENV_SCHEMA = z.object({
  DATABASE_URL: WORKER_ENV_SCHEMA.shape.DATABASE_URL,
  NODE_ENV: z.preprocess(unsetIfEmpty, z.enum(['development', 'test', 'production']).optional()),
  RELAY_PROFILE: z.preprocess(unsetIfEmpty, z.enum(['graded', 'production']).optional()),
  RELAY_SEED_DEMO: z.preprocess(unsetIfEmpty, z.enum(['true', 'false', 'showcase']).optional()),
});

export interface MigrateConfig {
  readonly databaseUrl: string;
  /**
   * Graded always seeds (the pack's checks need its workflows). Production seeds only with
   * RELAY_SEED_DEMO=true: the seeds' webhook secrets are public in the pack, so on a real deploy
   * they would be live hooks anyone can call (REQ-276, ASVS 15.2.3).
   */
  readonly seed: boolean;
  /**
   * The demo overlay's showcase templates (REQ-509, D-1712): only with RELAY_SEED_DEMO=showcase,
   * which also seeds the pack's workflows. Their AI steps need the demo's scripted model and the
   * api's input guard flag, which only compose.demo.yaml sets, so `true` (the bench, the Render
   * trial) leaves them out.
   */
  readonly showcase: boolean;
}

export function loadMigrateConfig(
  env: Readonly<Record<string, string | undefined>>,
): MigrateConfig {
  const parsed = MIGRATE_ENV_SCHEMA.safeParse(env);
  if (!parsed.success) {
    const variables = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    throw new ConfigError(
      variables,
      `invalid migrate config\n${variables
        .map((v) =>
          v === 'DATABASE_URL'
            ? '  DATABASE_URL: must be a postgres: URL'
            : `  ${v}: ${
                v === 'RELAY_PROFILE'
                  ? 'graded or production'
                  : v === 'RELAY_SEED_DEMO'
                    ? 'true, false or showcase'
                    : 'true or false'
              }`,
        )
        .join('\n')}`,
    );
  }
  const { DATABASE_URL, NODE_ENV, RELAY_PROFILE, RELAY_SEED_DEMO } = parsed.data;
  // As the api and worker do (REQ-201): the image sets NODE_ENV=production, and a deploy that
  // forgets the profile here must not fall back to graded and publish the public-secret seeds.
  if (NODE_ENV === 'production' && RELAY_PROFILE === undefined) {
    throw new ConfigError(
      ['RELAY_PROFILE'],
      'invalid migrate config\n  RELAY_PROFILE: required with NODE_ENV=production (graded or production)',
    );
  }
  return {
    databaseUrl: DATABASE_URL,
    seed:
      RELAY_PROFILE !== 'production' ||
      RELAY_SEED_DEMO === 'true' ||
      RELAY_SEED_DEMO === 'showcase',
    showcase: RELAY_SEED_DEMO === 'showcase',
  };
}

export function loadMigrateConfigFromProcess(): MigrateConfig {
  return loadMigrateConfig(process.env);
}

/**
 * Read only when RELAY_SEED_DEMO=showcase (D-1715), so graded and production migrate still read
 * nothing past MIGRATE_ENV_SCHEMA: where the incident showcase's GitHub calls go. The demo
 * overlay's alias by default; a host whose private names carry a suffix (Render) sets it.
 */
export const SHOWCASE_ENV_SCHEMA = z.object({
  RELAY_DEMO_GITHUB_URL: z.preprocess(
    unsetIfEmpty,
    z
      .url({ protocol: /^https?$/ })
      .refine((v) => {
        const u = URL.parse(v);
        return (
          u !== null &&
          u.pathname === '/' &&
          u.search === '' &&
          u.hash === '' &&
          u.username === '' &&
          u.password === ''
        );
      }, 'scheme, host and port only')
      .default('http://mock-github:9213'),
  ),
});

export function loadShowcaseConfig(env: Readonly<Record<string, string | undefined>>): {
  readonly githubUrl: string;
} {
  const parsed = SHOWCASE_ENV_SCHEMA.safeParse(env);
  if (!parsed.success)
    throw new ConfigError(
      ['RELAY_DEMO_GITHUB_URL'],
      'invalid migrate config\n  RELAY_DEMO_GITHUB_URL: an http(s) URL with scheme, host and port only',
    );
  return { githubUrl: new URL(parsed.data.RELAY_DEMO_GITHUB_URL).origin };
}

export function loadShowcaseConfigFromProcess(): { readonly githubUrl: string } {
  return loadShowcaseConfig(process.env);
}
