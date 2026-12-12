import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  AccessPolicyWrite,
  ENVIRONMENTS,
  flagOn,
  resolveProfile,
  resolveTenancy,
  type TenancyMode,
  RUNTIME_SETTINGS,
  type Environment,
  type RelayProfile,
  type FlagsResponse,
  type ResolvedFlag,
} from '@relay/contract';
import type { DatabasePoolConfig, LoginThrottlePolicy } from '@relay/db';
import type { OidcSettings } from './lib/oidc-client.js';
import { DEFAULT_SAML_MFA_CONTEXTS, samlCerts, type SamlSettings } from './lib/saml-client.js';
import { HOSTNAME, OIDC_PRESETS, parseGroupRoles, presetIssuer } from './lib/oidc-presets.js';
import {
  DEFAULT_ORG_RATE_LIMIT,
  DEFAULT_SESSION_RATE_LIMIT,
  type RateLimitPolicy,
} from './lib/rate-limiter.js';
import type { SettingsEnv } from './services/settings-service.js';
import { DEFAULT_TERMS_VERSION } from './services/terms-service.js';
import { DEFAULT_STEP_CEILING } from '@relay/sandbox';
import {
  EMBEDDINGS_ENV_SHAPE,
  embeddingsSettings,
  type EmbeddingsEnv,
  loadLocalKeks,
  type KekConfigResult,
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
  secureGatewayAdminUrl,
  type GatewayAdminSettings,
} from './adapters/gateway-admin-client.js';

/** `10.0.0.5`, `10.0.0.0/8`, `::1` or `fd00::/8`. */
function isAddressOrRange(entry: string): boolean {
  const [addr = '', bits, ...rest] = entry.split('/');
  const family = isIP(addr);
  if (family === 0 || rest.length > 0) return false;
  if (bits === undefined) return true;
  if (!/^\d{1,3}$/.test(bits)) return false;
  // A /0 would trust every address, which is no proxy list at all.
  const n = Number(bits);
  return n >= 1 && n <= (family === 4 ? 32 : 128);
}

const int = (min = 1, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
// A SAML attribute name: a URI or a plain name, nothing that could hide markup.
const samlAttribute = z.string().regex(/^[A-Za-z0-9_:./#-]{1,256}$/);
/** An Entra (Azure AD) id: an app registration or a tenant, either case. */
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The Teams bot's registration (REQ-462); ids are kept lower-case, as tokens carry them. */
export interface TeamsSettings {
  readonly appId: string;
  readonly appPassword: string;
  readonly tenantId: string;
  readonly publicUrl: string;
}

/** 32 random bytes in base64 is 44 characters with padding, 43 without (REQ-079). */
export const MIN_TOKEN_LENGTH = 43;
const PLACEHOLDER_TOKEN = 'change-me';

// The api's rows of the SAD section 13 env schema. Nothing else reads process.env.
// An uncommented `NAME=` in .env means unset, as on the worker.
// The same shape the contract's add-on requests accept.
const BYOK_MODEL = /^[A-Za-z0-9_.-]{1,40}\/[A-Za-z0-9_.:/-]{1,100}$/;
const blankIsUnset = (v: unknown): unknown =>
  typeof v === 'string' && v.trim() === '' ? undefined : v;

export const API_ENV_SCHEMA = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    // graded or production; required with NODE_ENV=production, checked with the flags below (REQ-201).
    RELAY_PROFILE: z.string().optional(),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: z.url().refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL'),
    DATABASE_POOL_MAX: int(1, 50).default(10),
    DATABASE_STATEMENT_TIMEOUT_MS: int().default(5_000),
    DATABASE_IDLE_TX_TIMEOUT_MS: int().default(15_000),
    DATABASE_LOCK_TIMEOUT_MS: int().default(2_000),
    // REQ-746: 0 leaves the request hold cap off.
    DATABASE_HOLD_CAP_MS: int(0, 600_000).default(0),
    // Loopback for host runs; compose sets 0.0.0.0 inside the container network.
    RELAY_API_HOST: z.string().min(1).default('127.0.0.1'),
    RELAY_API_PORT: int(1, 65_535).default(8_080),
    API_METRICS_PORT: int(1, 65_535).default(9_465),
    // Loopback unless compose sets 0.0.0.0 inside its network; the port is never published.
    METRICS_HOST: z.string().min(1).default('127.0.0.1'),
    API_DRAIN_MS: int().default(8_000),
    ENGINE_MAX_STEPS_CEILING: int(51).default(DEFAULT_STEP_CEILING),
    // The worker's retry rule, read with the worker's defaults so the api can explain it (REQ-386).
    HTTP_MAX_RETRIES: int(0, 10).default(5),
    RETRY_BASE_MS: int().default(2_000),
    RETRY_CAP_MS: int().default(30_000),
    // Required only while the demo token is accepted; production turns it off by default (REQ-276).
    RELAY_DEMO_TOKEN: z.preprocess(
      (v) => (typeof v === 'string' && v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    NL_COMPILER_ENABLED: bool.default(false),
    // The compiler's model, the same variables as the worker's. Always parsed, but required and
    // used only when the flag is on, so the api starts without AI_API_KEY by default (REQ-107).
    AI_BASE_URL: z.url().default('http://localhost:9001/v1'),
    AI_MODEL: z.string().min(1).optional(),
    AI_API_KEY: z.string().min(1).optional(),
    AI_TIMEOUT_MS: int().default(30_000),
    // A whole workflow is longer than a step's answer.
    AI_MAX_TOKENS: int().default(4_096),
    // The public demo replays the compiler's recorded answers with no model key (REQ-551).
    NL_COMPILER_AI: z.enum(['direct', 'recorded']).default('direct'),
    // The api's own names, so a worker in .env replaying or recording doesn't drag the api along.
    NL_COMPILER_RECORDINGS_FILE: z.preprocess(blankIsUnset, z.string().min(1).optional()),
    NL_COMPILER_RECORD_TO: z.preprocess(blankIsUnset, z.string().min(1).optional()),
    // Clarifying questions change the prompt, so they stay off until an eval run measures them (REQ-328).
    NL_COMPILER_QUESTIONS: bool.default(false),
    // Session lifetimes for local login (REQ-211); ASVS L2's ceilings by default.
    [RUNTIME_SETTINGS.session_idle_minutes.env]: z.coerce
      .number()
      .pipe(RUNTIME_SETTINGS.session_idle_minutes.schema)
      .default(RUNTIME_SETTINGS.session_idle_minutes.default),
    [RUNTIME_SETTINGS.session_absolute_hours.env]: z.coerce
      .number()
      .pipe(RUNTIME_SETTINGS.session_absolute_hours.schema)
      .default(RUNTIME_SETTINGS.session_absolute_hours.default),
    [RUNTIME_SETTINGS.require_totp_for_admins.env]: z
      .enum(['0', '1'])
      .transform(Number)
      .pipe(RUNTIME_SETTINGS.require_totp_for_admins.schema)
      .default(RUNTIME_SETTINGS.require_totp_for_admins.default),
    [RUNTIME_SETTINGS.publish_requires_review.env]: z
      .enum(['0', '1'])
      .transform(Number)
      .pipe(RUNTIME_SETTINGS.publish_requires_review.schema)
      .default(RUNTIME_SETTINGS.publish_requires_review.default),
    // Local login lockout and rate limit, per account (REQ-216, D-300).
    RELAY_LOGIN_WINDOW_MINUTES: int(1, 1_440).default(15),
    RELAY_LOGIN_MAX_ATTEMPTS: int(1, 1_000).default(10),
    RELAY_LOGIN_MAX_FAILURES: int(1, 100).default(5),
    RELAY_LOGIN_LOCK_MINUTES: int(1, 1_440).default(15),
    // Request limits per fixed window (REQ-260, D-302); read only with RELAY_RATE_LIMITS on.
    RELAY_RATE_WINDOW_SECONDS: int(1, 3_600).default(60),
    [RUNTIME_SETTINGS.hook_ip.env]: z.coerce
      .number()
      .pipe(RUNTIME_SETTINGS.hook_ip.schema)
      .default(RUNTIME_SETTINGS.hook_ip.default),
    [RUNTIME_SETTINGS.hook_workflow.env]: z.coerce
      .number()
      .pipe(RUNTIME_SETTINGS.hook_workflow.schema)
      .default(RUNTIME_SETTINGS.hook_workflow.default),
    [RUNTIME_SETTINGS.api_key.env]: z.coerce
      .number()
      .pipe(RUNTIME_SETTINGS.api_key.schema)
      .default(RUNTIME_SETTINGS.api_key.default),
    // Each signed-in user's requests in multi mode (REQ-787, D-2111); not a runtime setting, so a
    // tenant admin can't raise the limit that protects the other tenants.
    RELAY_RATE_SESSION: int(1, 1_000_000).default(DEFAULT_SESSION_RATE_LIMIT),
    // Each org's platform requests in multi mode when its plan sets none (REQ-756, D-2189).
    RELAY_RATE_ORG: int(1, 1_000_000).default(DEFAULT_ORG_RATE_LIMIT),
    // OIDC sign-in (REQ-211 part two, D-289); required and used only with RELAY_OIDC_LOGIN on.
    RELAY_OIDC_ISSUER: z.url().optional(),
    RELAY_OIDC_CLIENT_ID: z.string().min(1).max(255).optional(),
    RELAY_OIDC_CLIENT_SECRET: z.string().min(1).optional(),
    RELAY_OIDC_REDIRECT_URL: z.url().optional(),
    RELAY_OIDC_TIMEOUT_MS: int(1_000, 60_000).default(10_000),
    // Sign in with Google or GitHub (REQ-722, D-2134): production, multi mode, each pair set or
    // neither. The callback is RELAY_PUBLIC_URL + /auth/{provider}/callback.
    RELAY_GOOGLE_CLIENT_ID: z.string().min(1).max(255).optional(),
    RELAY_GOOGLE_CLIENT_SECRET: z.string().min(1).max(255).optional(),
    RELAY_GITHUB_CLIENT_ID: z.string().min(1).max(255).optional(),
    RELAY_GITHUB_CLIENT_SECRET: z.string().min(1).max(255).optional(),
    // Public sign-up (REQ-720, REQ-724, D-2200): production, multi mode. `invite_only` takes only
    // sign-ups that carry an org invite. The Turnstile pair turns the bot check on.
    RELAY_SIGNUP: z.enum(['open', 'invite_only']).default('open'),
    RELAY_TURNSTILE_SITE_KEY: z.string().min(1).max(100).optional(),
    RELAY_TURNSTILE_SECRET: z.string().min(1).max(255).optional(),
    // Let sign-ups through while Cloudflare can't be reached, rather than pause them.
    RELAY_TURNSTILE_FAIL_OPEN: bool.default(false),
    // Who may join a single-mode install (REQ-729, D-2400). Set, it pins the policy and the
    // settings page shows it read-only; unset, admins choose it (invite only until they do).
    RELAY_ACCESS_MODE: z.enum(['anyone', 'allowed_domains', 'invite_only']).optional(),
    // Comma-separated email domains for allowed_domains; each checked like the settings page's.
    RELAY_ACCESS_DOMAINS: z.string().max(13_000).default(''),
    RELAY_ACCESS_DEFAULT_ROLE: z.enum(['editor', 'approver', 'viewer']).default('viewer'),
    // How SSO sign-in proves MFA (REQ-276): `amr`, the ID token says so (RFC 8176), or `idp`, the
    // operator states the provider enforces it for every Relay user.
    RELAY_OIDC_MFA: z.enum(['amr', 'idp']).default('amr'),
    // The oldest provider sign-in Relay accepts, sent as max_age; default the session's lifetime.
    // Empty means unset, so `RELAY_OIDC_MAX_AGE_SECONDS=` takes the default rather than 0.
    RELAY_OIDC_MAX_AGE_SECONDS: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      int(60, 2_592_000).optional(),
    ),
    // Provider presets and group roles (REQ-472, D-1492); read only with RELAY_OIDC_LOGIN on.
    RELAY_OIDC_PRESET: z.enum(OIDC_PRESETS).optional(),
    RELAY_OIDC_TENANT: z.string().min(1).max(255).optional(),
    RELAY_OIDC_DOMAIN: z.string().min(1).max(253).optional(),
    RELAY_OIDC_HOSTED_DOMAIN: z.string().min(1).max(253).optional(),
    RELAY_OIDC_GROUP_ROLES: z.string().min(1).max(65_536).optional(),
    RELAY_OIDC_GROUPS_CLAIM: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_:./-]{0,127}$/)
      .default('groups'),
    // Platform operators (REQ-780, D-2180): comma-separated user ids, multi mode only.
    RELAY_OPERATOR_USER_IDS: z.preprocess(
      blankIsUnset,
      z
        .string()
        .regex(
          /^usr_[A-Za-z0-9_-]{1,64}(,usr_[A-Za-z0-9_-]{1,64}){0,19}$/,
          'must be 1 to 20 comma-separated user ids (usr_...)',
        )
        .optional(),
    ),
    // SAML sign-in (REQ-737, D-2218); required and used only with RELAY_SAML_LOGIN on.
    RELAY_SAML_ENTRY_POINT: z.url().optional(),
    RELAY_SAML_IDP_ISSUER: z.string().min(1).max(1_024).optional(),
    // The IdP's signing certificate(s), PEM; two during a rollover.
    RELAY_SAML_IDP_CERT: z.string().min(1).max(65_536).optional(),
    // Relay's entity id at the IdP; default <RELAY_PUBLIC_URL>/auth/saml/metadata.
    RELAY_SAML_SP_ENTITY_ID: z.string().min(1).max(1_024).optional(),
    // `context`: the assertion's AuthnContextClassRef must be one of RELAY_SAML_MFA_CONTEXTS;
    // `idp`: the operator states the IdP enforces MFA for every Relay user.
    RELAY_SAML_MFA: z.enum(['context', 'idp']).default('context'),
    RELAY_SAML_MFA_CONTEXTS: z.string().min(1).max(4_096).optional(),
    RELAY_SAML_EMAIL_ATTRIBUTE: samlAttribute.optional(),
    RELAY_SAML_NAME_ATTRIBUTE: samlAttribute.optional(),
    // Slack interactive approvals (REQ-461); required and used only with RELAY_SLACK_APPROVALS on.
    RELAY_SLACK_SIGNING_SECRET: z.string().min(16).max(256).optional(),
    // Stripe billing (REQ-771); required with RELAY_BILLING on. Comma-separated while rotating.
    STRIPE_WEBHOOK_SECRET: z.string().min(16).max(1_024).optional(),
    // Checkout and the Customer Portal (REQ-771 part three); optional, both or neither.
    STRIPE_SECRET_KEY: z.string().min(20).max(256).optional(),
    // Metered usage (REQ-772): `meter=stripe_event_name` pairs, comma-separated, e.g.
    // `runs=relay_runs,ai_spend_micros=relay_ai_spend`. Needs RELAY_USAGE_METERING and the key.
    STRIPE_METER_EVENTS: z
      .string()
      .regex(
        /^(runs|steps|ai_spend_micros)=[A-Za-z0-9_]{1,100}(,(runs|steps|ai_spend_micros)=[A-Za-z0-9_]{1,100})*$/,
        'must be meter=event_name pairs for runs, steps or ai_spend_micros',
      )
      .refine(
        (v) => new Set(v.split(',').map((p) => p.split('=')[0])).size === v.split(',').length,
        'names each meter once',
      )
      .optional(),
    STRIPE_TEAM_PRICE_ID: z
      .string()
      .regex(/^price_[A-Za-z0-9]{1,64}$/, 'must be a Stripe price id')
      .optional(),
    // The yearly price of the same plan (REQ-771 part four); unset offers monthly only.
    STRIPE_TEAM_YEARLY_PRICE_ID: z
      .string()
      .regex(/^price_[A-Za-z0-9]{1,64}$/, 'must be a Stripe price id')
      .optional(),
    RELAY_APPROVAL_LINK_SECRET: z.string().min(32).max(256).optional(),
    // Where people open the console, for the link Slack offers an unlinked user.
    RELAY_PUBLIC_URL: z.url().optional(),
    // The terms and privacy version sign-up asks people to accept (REQ-720, REQ-727, D-2056); bump it when
    // either page changes, and everyone is asked again at their next sign-in.
    RELAY_TERMS_VERSION: z
      .string()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/,
        'must be letters, digits, dot, dash or underscore',
      )
      .default(DEFAULT_TERMS_VERSION),
    // Which environment this deployment is, for promotions between deployments (REQ-590).
    RELAY_ENVIRONMENT: z.enum(ENVIRONMENTS).optional(),
    // Teams interactive approvals (REQ-462): the bot's Entra app registration, and the one Entra
    // tenant whose activities are taken. Required and used only with RELAY_TEAMS_APPROVALS on.
    RELAY_TEAMS_APP_ID: z.string().regex(GUID).optional(),
    RELAY_TEAMS_APP_PASSWORD: z.string().min(16).max(256).optional(),
    RELAY_TEAMS_TENANT_ID: z.string().regex(GUID).optional(),
    // The reverse proxy that ends TLS (REQ-269): IPs or CIDR ranges, comma-separated.
    RELAY_TRUSTED_PROXIES: z
      .string()
      .optional()
      .transform((v) =>
        v === undefined || v.trim() === '' ? [] : v.split(',').map((p) => p.trim()),
      )
      .refine(
        (list) => list.every(isAddressOrRange),
        'must be IP addresses or CIDR ranges, comma-separated',
      ),
    // The AI gateway's admin API (REQ-419, ADR-0006); required and used only with RELAY_AI_GATEWAY on.
    AI_GATEWAY_ADMIN_URL: z
      .url({ protocol: /^https?$/ })
      // The token goes in a header; credentials in the URL would be a second, logged secret.
      .refine(
        // Refinements run even after z.url() fails, and new URL() throws on a non-URL.
        (v) => !URL.canParse(v) || (new URL(v).username === '' && new URL(v).password === ''),
        'must not carry a user or password',
      )
      .optional(),
    AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN: z
      .url({ protocol: /^http$/ })
      .refine((value) => URL.parse(value)?.origin === value, 'must be an exact HTTP origin')
      .optional(),
    AI_GATEWAY_ADMIN_TOKEN: z.string().min(32).optional(),
    AI_GATEWAY_TIMEOUT_MS: int(100, 60_000).default(5_000),
    // The trial's add-ons on the caller's own key (REQ-653, D-1972); read only with RELAY_BYOK on.
    // The gateway's OpenAI-compatible base (…/v1) and its byok virtual key; the caller's key rides
    // each call in a header and is kept nowhere.
    RELAY_BYOK_GATEWAY_URL: z.preprocess(
      blankIsUnset,
      z
        .url({ protocol: /^https?$/ })
        .refine((v) => {
          const u = URL.parse(v);
          return u !== null && u.username === '' && u.password === '';
        }, 'must not carry a user or password')
        .optional(),
    ),
    RELAY_BYOK_GATEWAY_KEY: z.preprocess(blankIsUnset, z.string().min(32).max(256).optional()),
    // `provider/model` as the gateway's PRISM_BYOK_ALLOWLIST names them; the first is the default.
    RELAY_BYOK_MODELS: z.preprocess(
      blankIsUnset,
      z
        .string()
        .transform((v) => [
          ...new Set(
            v
              .split(',')
              .map((m) => m.trim())
              .filter((m) => m !== ''),
          ),
        ])
        .refine((ms) => ms.length > 0 && ms.length <= 20, 'must name 1 to 20 models')
        .refine((ms) => ms.every((m) => BYOK_MODEL.test(m)), 'each model must be provider/model')
        .optional(),
    ),
    RELAY_BYOK_CALLS_PER_HOUR: int(1, 1_000).default(20),
    RELAY_BYOK_CONCURRENCY: int(1, 64).default(4),
    RELAY_BYOK_TIMEOUT_MS: int(1_000, 120_000).default(60_000),
    RELAY_BYOK_MAX_TOKENS: int(64, 16_000).default(4_000),
    // Where rate limit buckets and the run feed's fan-out live (REQ-587, REQ-587a). Postgres is the
    // default and graded's only choice; redis needs RELAY_REDIS_URL and falls back to Postgres.
    RELAY_ADAPTERS: z.enum(['postgres', 'redis']).default('postgres'),
    RELAY_REDIS_URL: z
      .url({ protocol: /^rediss?$/ })
      // The client reads the path as a database number and throws at startup on anything else.
      .refine(
        (v) => !URL.canParse(v) || /^\/?\d*$/.test(new URL(v).pathname),
        'path must be a database number',
      )
      .optional(),
    // The secrets store's KEK (REQ-223, D-310); required and used only with RELAY_SECRETS on.
    RELAY_SECRETS_KEK: z.string().min(1).optional(),
    RELAY_SECRETS_KEK_FILE: z.string().min(1).optional(),
    RELAY_SECRETS_KEK_PREVIOUS: z.string().optional(),
    RELAY_SECRETS_ORG_KEKS_FILE: z.string().min(1).optional(),
    // What System health shows as the instance version (REQ-433): an image tag or commit, set at deploy.
    RELAY_VERSION: z
      .string()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/,
        'must be 1 to 64 letters, digits, dots, dashes, plus or underscores',
      )
      .optional(),
    // The change feed (REQ-235, D-335): how often its relay polls run_events when caught up,
    // and how long an event every cursor has passed is kept.
    RELAY_CHANGE_FEED_POLL_MS: int(50, 60_000).default(1_000),
    RELAY_RUN_EVENTS_RETENTION_HOURS: int(1, 8_760).default(72),
    // Open GET /events streams one api process holds (REQ-235); past it a new one gets 429.
    RELAY_EVENTS_MAX_STREAMS: int(1, 10_000).default(500),
    // The hosted trial (REQ-486, D-1454); read only with RELAY_HOSTED_DEMO on. The workflows a
    // visitor may start, comma-separated ids, and the limits that keep one visitor or one
    // address from filling the pool.
    RELAY_DEMO_WORKFLOWS: z
      .string()
      .default('wf_support_triage,wf_expense_approval,wf_slow_fulfillment')
      .transform((v) => [
        ...new Set(
          v
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id !== ''),
        ),
      ])
      .refine((ids) => ids.length > 0 && ids.length <= 50, 'must name 1 to 50 workflow ids'),
    RELAY_DEMO_STARTS_PER_HOUR: int(1, 1_000).default(20),
    RELAY_DEMO_ACTIVE_RUNS: int(1, 10_000).default(50),
    RELAY_DEMO_VISITORS_PER_HOUR: int(1, 1_000).default(10),
    RELAY_DEMO_VISITOR_HOURS: int(1, 168).default(24),
    // How often the trial sweep clears expired visitors' runs (REQ-486 part three, D-1457).
    RELAY_DEMO_SWEEP_SECONDS: int(10, 86_400).default(300),
    // The hosted trial's shared demo account (REQ-652); read only with RELAY_DEMO_ACCOUNT on.
    RELAY_DEMO_ACCOUNT_EMAIL: z.preprocess(blankIsUnset, z.email().max(254).optional()),
    // Limits enforcement (REQ-234, D-381); read only with RELAY_ENFORCE_LIMITS on. A queued run
    // never started this long after it was created is cancelled; 0 turns that off.
    RELAY_QUEUE_TTL_SECONDS: int(0, 2_592_000).default(86_400),
    RELAY_LIMITS_SWEEP_SECONDS: int(1, 3_600).default(15),
    // Queue admission (REQ-261, D-400); read only with RELAY_QUEUE_ADMISSION on. A trigger is
    // refused with 503 queue_full while this many due jobs already wait for a worker.
    RELAY_MAX_READY_JOBS: int(1, 1_000_000).default(10_000),
    // Intake hold (REQ-385, D-1699); read only with RELAY_INTAKE_HOLD on. A held workflow refuses
    // a manual trigger, hook, re-run or recovery with 503 queue_full once this many runs wait.
    RELAY_MAX_HELD_RUNS: int(1, 1_000_000).default(10_000),
    // Priority (REQ-265, D-404); read only with RELAY_PRIORITY on. A `priority: "high"` run's job
    // sorts as if it had been due this much longer, so it goes ahead of up to this much backlog.
    RELAY_PRIORITY_OFFSET_SECONDS: int(1, 86_400).default(60),
    // Bulk cancel and re-run (REQ-232, D-327), production profile: how many runs one request may
    // match, and how many runs one api process works per second across every bulk action.
    RELAY_BULK_MAX_RUNS: int(1, 10_000).default(1_000),
    RELAY_BULK_RATE_PER_SECOND: int(1, 200).default(10),
    // Run retention (REQ-267, D-328); read only with RELAY_RETENTION on. Runs per purge batch
    // (one transaction each), how often the job looks, and the relay_purge login it deletes as.
    RELAY_PURGE_BATCH: int(1, 5_000).default(500),
    RELAY_PURGE_EVERY_SECONDS: int(60, 86_400).default(3_600),
    // Usage metering (REQ-751); read only with RELAY_USAGE_METERING on.
    RELAY_USAGE_ROLLUP_EVERY_SECONDS: int(60, 86_400).default(900),
    DATABASE_PURGE_URL: z
      .url()
      .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgres: URL')
      .optional(),
    OTEL_ENABLED: bool.default(false),
    // OTLP export: endpoint, headers, timeout, sampler and resource attributes (REQ-274, D-330),
    // and the hosted backend presets (REQ-474, D-1770).
    ...OTLP_ENV_SHAPE,
    // Knowledge base embeddings (REQ-475): read only while RELAY_KNOWLEDGE_BASE is on.
    ...EMBEDDINGS_ENV_SHAPE,
    // Error reporting to Sentry, off unless SENTRY_DSN is set (REQ-474, D-1772).
    ...SENTRY_ENV_SHAPE,
  })
  .superRefine((env, ctx) => {
    if (env.RELAY_ACCESS_MODE !== undefined) {
      const policy = AccessPolicyWrite.safeParse(accessPolicyInput(env));
      if (!policy.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['RELAY_ACCESS_DOMAINS'],
          message: policy.error.issues.map((i) => i.message).join('; '),
        });
      }
    } else if (env.RELAY_ACCESS_DOMAINS.trim() !== '') {
      // Domains alone would be dropped without a word; the operator meant allowed_domains.
      ctx.addIssue({
        code: 'custom',
        path: ['RELAY_ACCESS_MODE'],
        message: 'set RELAY_ACCESS_MODE=allowed_domains for RELAY_ACCESS_DOMAINS to apply',
      });
    }
    if (env.API_METRICS_PORT === env.RELAY_API_PORT) {
      ctx.addIssue({
        code: 'custom',
        path: ['API_METRICS_PORT'],
        message: 'must differ from RELAY_API_PORT',
      });
    }
    if (env.NL_COMPILER_ENABLED) {
      const needed =
        env.NL_COMPILER_AI === 'recorded'
          ? (['AI_MODEL', 'NL_COMPILER_RECORDINGS_FILE'] as const)
          : (['AI_MODEL', 'AI_API_KEY'] as const);
      for (const name of needed) {
        if (env[name] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message:
              name === 'NL_COMPILER_RECORDINGS_FILE'
                ? 'is required when NL_COMPILER_AI=recorded'
                : 'is required when NL_COMPILER_ENABLED=true',
          });
        }
      }
    }
    if (env.NL_COMPILER_RECORDINGS_FILE !== undefined && env.NL_COMPILER_AI !== 'recorded') {
      ctx.addIssue({
        code: 'custom',
        path: ['NL_COMPILER_RECORDINGS_FILE'],
        message: 'is read only with NL_COMPILER_AI=recorded',
      });
    }
    if (env.NL_COMPILER_RECORD_TO !== undefined && env.NL_COMPILER_AI !== 'direct') {
      ctx.addIssue({
        code: 'custom',
        path: ['NL_COMPILER_RECORD_TO'],
        message: 'records live answers, so it needs NL_COMPILER_AI=direct',
      });
    }
    if (env.RETRY_CAP_MS < env.RETRY_BASE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['RETRY_CAP_MS'],
        message: 'must be at least RETRY_BASE_MS',
      });
    }
    if (env.RELAY_LOGIN_MAX_FAILURES > env.RELAY_LOGIN_MAX_ATTEMPTS) {
      ctx.addIssue({
        code: 'custom',
        path: ['RELAY_LOGIN_MAX_FAILURES'],
        message: 'must not be more than RELAY_LOGIN_MAX_ATTEMPTS, or the lockout never triggers',
      });
    }
    if (env.NODE_ENV === 'development' || env.RELAY_DEMO_TOKEN === undefined) return;
    if (env.RELAY_DEMO_TOKEN === PLACEHOLDER_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['RELAY_DEMO_TOKEN'],
        message: `must not be the ${PLACEHOLDER_TOKEN} placeholder outside development`,
      });
    } else if (env.RELAY_DEMO_TOKEN.length < MIN_TOKEN_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        path: ['RELAY_DEMO_TOKEN'],
        message: `must be at least ${String(MIN_TOKEN_LENGTH)} characters outside development (openssl rand -base64 32)`,
      });
    }
  });

export type LogLevel = z.infer<typeof API_ENV_SCHEMA>['LOG_LEVEL'];

export interface ApiConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly profile: RelayProfile;
  /** Every registry flag this process reads, resolved for the profile (REQ-201). */
  readonly flags: readonly ResolvedFlag[];
  /** One org or many on this install (REQ-701); single unless RELAY_TENANCY=multi. */
  readonly tenancy: TenancyMode;
  /** RELAY_OPERATOR_USER_IDS (REQ-780): the platform operators; empty means no operator routes. */
  readonly operatorUserIds: readonly string[];
  readonly log: { readonly level: LogLevel };
  readonly database: DatabasePoolConfig;
  /** DATABASE_HOLD_CAP_MS (REQ-746): the longest a request's transaction may hold a connection; null is off. */
  readonly holdCapMs: number | null;
  readonly stepCeiling: number;
  /** The worker-wide retry rule, the same env as the worker's (REQ-386 explains it). */
  readonly retry: {
    readonly httpMaxRetries: number;
    readonly retryBaseMs: number;
    readonly retryCapMs: number;
  };
  readonly http: {
    readonly host: string;
    readonly port: number;
    readonly drainMs: number;
    /** Proxies whose X-Forwarded-* headers are believed; empty trusts none (REQ-269). */
    readonly trustedProxies: readonly string[];
  };
  readonly metrics: { readonly host: string; readonly port: number };
  readonly auth: {
    /** Null when unset, which only RELAY_DEMO_TOKEN_DISABLED allows. */
    readonly relayDemoToken: string | null;
    readonly sessionIdleSeconds: number;
    readonly sessionAbsoluteSeconds: number;
    readonly loginThrottle: LoginThrottlePolicy;
  };
  /** Request limits (REQ-260); null with RELAY_RATE_LIMITS off, always under graded. */
  readonly rateLimits: RateLimitPolicy | null;
  /** REQ-587: null keeps every platform port on Postgres. */
  readonly redis: { readonly url: string } | null;
  readonly settingsEnv: SettingsEnv;
  /** The gateway's admin API, set only when RELAY_AI_GATEWAY is on (REQ-419). The token is never logged. */
  readonly aiGateway: GatewayAdminSettings | null;
  /** The KEKs, set only when RELAY_SECRETS is on (REQ-223). Never logged. */
  readonly secrets: LocalKeks | null;
  /** What System health reports about this process (REQ-433). Never a key, only where it came from. */
  readonly instance: {
    readonly version: string | null;
    readonly secretsKek: 'env' | 'file' | 'off';
    readonly previousKeks: number;
  };
  /** What System health says about traces and errors: on or off and the preset, never a key, a DSN or a host (REQ-474). */
  readonly telemetry: {
    readonly tracing: boolean;
    readonly otlpPreset: 'datadog' | 'grafana' | 'honeycomb' | null;
    readonly errorReporting: boolean;
    readonly errorEnvironment: string | null;
  };
  /** Set only when RELAY_OIDC_LOGIN is on (REQ-211). */
  readonly oidc: OidcSettings | null;
  /** Set only when RELAY_SAML_LOGIN is on (REQ-737). */
  readonly saml: SamlSettings | null;
  /**
   * Sign in with Google or GitHub (REQ-722): each set only when its id and secret are, under the
   * production profile with RELAY_PUBLIC_URL. Secrets are never logged.
   */
  readonly signInProviders: {
    readonly google: ProviderClientSettings | null;
    readonly github: ProviderClientSettings | null;
  };
  /**
   * RELAY_PUBLIC_URL without a trailing slash, when it is https (http only on localhost) with no
   * query or fragment; OAuth2 consent sends people back to it (REQ-466 part two).
   */
  readonly publicUrl: string | null;
  /** RELAY_TERMS_VERSION (REQ-727). */
  readonly termsVersion: string;
  /** RELAY_ACCESS_MODE and its domains and role (REQ-729); null when admins set the policy. */
  readonly accessPolicy: AccessPolicyWrite | null;
  /** Public sign-up (REQ-720, REQ-724). The Turnstile secret is never logged. */
  readonly signup: {
    readonly mode: 'open' | 'invite_only';
    readonly turnstile: {
      readonly siteKey: string;
      readonly secret: string;
      readonly failOpen: boolean;
    } | null;
  };
  /** Set only when RELAY_SLACK_APPROVALS is on (REQ-461). The secret is never logged. */
  readonly slack: { readonly signingSecret: string; readonly publicUrl: string } | null;
  /** Stripe billing (REQ-771); null unless RELAY_BILLING is on. */
  readonly billing: {
    readonly webhookSecrets: readonly string[];
    /** Set only with STRIPE_SECRET_KEY; the key is never logged. */
    readonly checkout: {
      readonly secretKey: string;
      readonly teamPriceId: string;
      /** Null when only monthly billing is offered. */
      readonly teamYearlyPriceId: string | null;
      /** The console's billing page, where Stripe sends the browser back. */
      readonly returnUrl: string;
    } | null;
  } | null;
  /** Set only when RELAY_EMAIL_APPROVALS is on (REQ-464). The secret is never logged. */
  readonly emailApprovals: { readonly linkSecret: string } | null;
  /** Set only when RELAY_TEAMS_APPROVALS is on (REQ-462). The password is never logged. */
  readonly teams: TeamsSettings | null;
  /** Set only when RELAY_KNOWLEDGE_BASE is on: the embedding model for uploads (REQ-475). */
  readonly embeddings: EmbeddingsEnv | null;
  readonly nlCompilerEnabled: boolean;
  /** Set only when the compiler is on: a live model, or recorded answers replayed (REQ-551). */
  readonly compilerAi:
    | {
        readonly mode: 'direct';
        readonly baseUrl: string;
        readonly model: string;
        readonly apiKey: string;
        readonly timeoutMs: number;
        readonly maxTokens: number;
        /** NL_COMPILER_RECORD_TO: each answered call is appended here as a recordings line. */
        readonly recordTo: string | null;
        /** NL_COMPILER_QUESTIONS: the prompt asks for clarifying questions (REQ-328). */
        readonly questions: boolean;
      }
    | {
        readonly mode: 'recorded';
        readonly model: string;
        readonly recordingsFile: string;
        readonly timeoutMs: number;
        readonly maxTokens: number;
        readonly questions: boolean;
      }
    | null;
  /** The run_events relay and its retention (REQ-235). */
  readonly changeFeed: {
    readonly pollMs: number;
    readonly retentionSeconds: number;
    /** SSE streams per process (REQ-235 part two). */
    readonly maxStreams: number;
  };
  /** The hosted trial (REQ-486); null unless RELAY_HOSTED_DEMO is on, so always under graded. */
  readonly demo: DemoSettings | null;
  /** The add-ons on the caller's own key (REQ-653); null unless RELAY_BYOK is on. The key is never logged. */
  readonly byok: ByokConfig | null;
  /** The demo account's email, lowercased (REQ-652); null unless RELAY_DEMO_ACCOUNT is on. */
  readonly demoAccountEmail: string | null;
  /** RELAY_ENVIRONMENT (REQ-590); null when unset, and always under graded. */
  readonly environment: Environment | null;
  /** The limits sweeper (REQ-234); null unless RELAY_ENFORCE_LIMITS is on. */
  readonly limits: { readonly queueTtlSeconds: number; readonly sweepMs: number } | null;
  /** Queue admission (REQ-261); null unless RELAY_QUEUE_ADMISSION is on, so always under graded. */
  readonly maxReadyJobs: number | null;
  /** The intake hold's cap on a held workflow's waiting runs (REQ-385); null unless RELAY_INTAKE_HOLD is on. */
  readonly maxHeldRuns: number | null;
  /** Priority credit for a high-priority run, in ms (REQ-265); null unless RELAY_PRIORITY is on. */
  readonly priorityOffsetMs: number | null;
  /** Run retention (REQ-267); null unless RELAY_RETENTION is on. */
  readonly retention: {
    readonly batch: number;
    readonly everyMs: number;
    /**
     * The purge job's pool, through DATABASE_PURGE_URL, a login in the relay_purge role (REQ-218).
     * Null without it: no job runs and a retention can't be set, only cleared (D-328). There is no
     * fallback to DATABASE_URL, since letting the api's login act as relay_purge would hand every
     * api session the purge role's deletes.
     */
    readonly purgeDatabase: DatabasePoolConfig | null;
  } | null;
  /** The daily usage rollup (REQ-751); null unless RELAY_USAGE_METERING is on. */
  readonly usageMetering: {
    readonly everyMs: number;
    /** Set only with RELAY_BILLING, STRIPE_SECRET_KEY and STRIPE_METER_EVENTS (REQ-772). */
    readonly meters: {
      readonly secretKey: string;
      readonly events: Readonly<Partial<Record<'runs' | 'steps' | 'ai_spend_micros', string>>>;
    } | null;
  } | null;
  /** Bulk cancel and re-run (REQ-232); null under graded, which has no bulk routes. */
  readonly bulk: { readonly maxRuns: number; readonly ratePerSecond: number } | null;
  readonly otel: {
    readonly enabled: boolean;
    readonly endpoint: string;
    /** Holds the exporter's auth headers: never log it. */
    readonly export: OtlpExport;
  };
  /** Sentry error reporting (REQ-474); null when SENTRY_DSN is unset. Holds the DSN: never log it. */
  readonly errors: ErrorReportingConfig | null;
}

export interface DemoSettings {
  /** The only workflows a visitor may start or see. */
  readonly workflowIds: readonly string[];
  /** Runs one visitor may start in an hour. */
  readonly startsPerHour: number;
  /** Queued or running demo runs across every visitor; past it a start gets 503 queue_full. */
  readonly activeRuns: number;
  /** New visitors one address may get in an hour. */
  readonly visitorsPerAddressHour: number;
  readonly visitorSeconds: number;
  /** How often expired visitors' runs are cancelled and erased (needs DATABASE_PURGE_URL). */
  readonly sweepMs: number;
  /** The purge login the sweep erases through, whether or not retention is on; null without it. */
  readonly purgeDatabase: DatabasePoolConfig | null;
}

/** The purge login's pool when retention or the trial's sweep needs one; null otherwise. */
export function purgeDatabaseOf(
  config: Pick<ApiConfig, 'retention' | 'demo'>,
): DatabasePoolConfig | null {
  return config.retention?.purgeDatabase ?? config.demo?.purgeDatabase ?? null;
}

/** Why the trial's sweep can't run, for an error at start (REQ-486); null when it can or the trial is off. */
export function demoSweepProblem(config: Pick<ApiConfig, 'demo'>): string | null {
  return config.demo !== null && config.demo.purgeDatabase === null
    ? 'the hosted trial is on but DATABASE_PURGE_URL is not set: expired visitors and their runs will not be cleared (RUNBOOK, Hosted trial)'
    : null;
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

const SESSION_LIMIT_ISSUE = {
  path: 'RELAY_SESSION_IDLE_MINUTES',
  message: 'effective idle timeout must not be longer than the effective absolute session lifetime',
};

export function validateSessionLimits(idleSeconds: number, absoluteSeconds: number): void {
  const issue = sessionLimitIssue(idleSeconds, absoluteSeconds);
  if (issue !== undefined) throw new ConfigError([issue.path], issue.message);
}

export function sessionLimitIssue(idleSeconds: number, absoluteSeconds: number) {
  return idleSeconds > absoluteSeconds ? SESSION_LIMIT_ISSUE : undefined;
}

/** The api's secrets that may come from a file as `<NAME>_FILE` (REQ-276, D-409). */
export const API_SECRET_FILES = [
  'RELAY_DEMO_TOKEN',
  'RELAY_OIDC_CLIENT_SECRET',
  'RELAY_GOOGLE_CLIENT_SECRET',
  'RELAY_GITHUB_CLIENT_SECRET',
  'RELAY_TURNSTILE_SECRET',
  'AI_API_KEY',
  'EMBEDDINGS_API_KEY',
  'AI_GATEWAY_ADMIN_TOKEN',
  'RELAY_BYOK_GATEWAY_KEY',
  'RELAY_SLACK_SIGNING_SECRET',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_SECRET_KEY',
  'RELAY_APPROVAL_LINK_SECRET',
  'RELAY_TEAMS_APP_PASSWORD',
  // The URL can carry the Redis password.
  'RELAY_REDIS_URL',
] as const;

/** Parses the api's env once at startup; a bad value throws naming the variable (REQ-070). */
export function loadApiConfig(
  rawEnv: Readonly<Record<string, string | undefined>>,
  readFile?: (path: string) => string,
): ApiConfig {
  const files = resolveSecretFiles(rawEnv, API_SECRET_FILES, readFile);
  const env = files.env;
  // The registry reads the raw env, so a flag's source (default or env) is known.
  const profile = resolveProfile(env, 'api');
  const parsed = API_ENV_SCHEMA.safeParse(
    profile.ok && profile.profile === 'production'
      ? env
      : {
          ...env,
          RELAY_REQUIRE_TOTP_FOR_ADMINS: undefined,
          RELAY_PUBLISH_REQUIRES_REVIEW: undefined,
        },
  );
  const tenancy = profile.ok ? resolveTenancy(env, profile.profile) : null;
  const multi = tenancy?.ok === true && tenancy.mode === 'multi';
  const keks =
    parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_SECRETS')
      ? loadLocalKeks({
          kek: parsed.data.RELAY_SECRETS_KEK,
          kekFile: parsed.data.RELAY_SECRETS_KEK_FILE,
          previous: parsed.data.RELAY_SECRETS_KEK_PREVIOUS,
          orgKeksFile: parsed.data.RELAY_SECRETS_ORG_KEKS_FILE,
        })
      : null;
  // One message lists every problem, schema and profile alike. Messages name the variable and
  // the rule, never the value, so a token can't reach stderr.
  const issues = [
    ...(parsed.success
      ? []
      : parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))),
    ...(profile.ok ? [] : profile.issues),
    ...(tenancy === null || tenancy.ok ? [] : tenancy.issues),
    // Shared bearer tokens act as ws_default, so on a multi install they would reach one tenant
    // with no user behind them (REQ-701, D-2001).
    ...(multi && env['RELAY_DEMO_TOKEN'] !== undefined && env['RELAY_DEMO_TOKEN'] !== ''
      ? [{ path: 'RELAY_DEMO_TOKEN', message: 'must be unset with RELAY_TENANCY=multi' }]
      : []),
    ...(multi && profile.ok && flagOn(profile.flags, 'RELAY_HOSTED_DEMO')
      ? [{ path: 'RELAY_HOSTED_DEMO', message: 'must be off with RELAY_TENANCY=multi' }]
      : []),
    // Per-org SSO seals client secrets under the secrets KEK (REQ-736).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_ORG_SSO') &&
    !flagOn(profile.flags, 'RELAY_SECRETS')
      ? [{ path: 'RELAY_ORG_SSO', message: 'needs RELAY_SECRETS=true and a secrets KEK' }]
      : []),
    // A single-mode install has one org and its owner; an operator above it has nothing to run.
    ...(!multi && (env['RELAY_OPERATOR_USER_IDS'] ?? '').trim() !== ''
      ? [{ path: 'RELAY_OPERATOR_USER_IDS', message: 'needs RELAY_TENANCY=multi' }]
      : []),
    ...files.issues,
    // A missing production override is resolved from workspace settings before sign-in starts.
    ...(parsed.success &&
    profile.ok &&
    (profile.profile === 'graded' ||
      (env.RELAY_SESSION_IDLE_MINUTES !== undefined &&
        env.RELAY_SESSION_ABSOLUTE_HOURS !== undefined)) &&
    parsed.data.RELAY_SESSION_IDLE_MINUTES > parsed.data.RELAY_SESSION_ABSOLUTE_HOURS * 60
      ? [SESSION_LIMIT_ISSUE]
      : []),
    // With the demo token off and neither keys nor a sign-in on, no credential could reach a
    // platform route (REQ-212, REQ-276).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_DEMO_TOKEN_DISABLED') &&
    !flagOn(profile.flags, 'RELAY_API_KEYS') &&
    !signInOn(profile.flags)
      ? [
          {
            path: 'RELAY_DEMO_TOKEN_DISABLED',
            message:
              'needs RELAY_API_KEYS, RELAY_LOCAL_LOGIN, RELAY_OIDC_LOGIN or RELAY_SAML_LOGIN on, or nothing could sign in',
          },
        ]
      : []),
    // Graded answers come from the mock model only, never a replay or a recording (REQ-551), on the
    // v1 prompt (REQ-328).
    ...(parsed.success && profile.ok && profile.profile === 'graded'
      ? [
          ...(parsed.data.NL_COMPILER_AI === 'recorded'
            ? [
                {
                  path: 'NL_COMPILER_AI',
                  message: 'recorded is refused under RELAY_PROFILE=graded',
                },
              ]
            : []),
          ...(parsed.data.NL_COMPILER_RECORD_TO === undefined
            ? []
            : [
                {
                  path: 'NL_COMPILER_RECORD_TO',
                  message: 'can not be set under RELAY_PROFILE=graded',
                },
              ]),
          // Questions change the prompt, and graded keeps the measured v1 prompt (REQ-328).
          ...(parsed.data.NL_COMPILER_QUESTIONS
            ? [
                {
                  path: 'NL_COMPILER_QUESTIONS',
                  message: 'can not be on under RELAY_PROFILE=graded',
                },
              ]
            : []),
        ]
      : []),
    // While the demo token is accepted it must be set (graded always accepts it).
    ...(parsed.success &&
    profile.ok &&
    !flagOn(profile.flags, 'RELAY_DEMO_TOKEN_DISABLED') &&
    parsed.data.RELAY_DEMO_TOKEN === undefined
      ? [
          {
            path: 'RELAY_DEMO_TOKEN',
            message: 'is required unless RELAY_DEMO_TOKEN_DISABLED=true',
          },
        ]
      : []),
    // Forwarded headers change the client address v1 logs, so graded refuses them.
    ...(parsed.success &&
    profile.ok &&
    profile.profile === 'graded' &&
    parsed.data.RELAY_TRUSTED_PROXIES.length > 0
      ? [{ path: 'RELAY_TRUSTED_PROXIES', message: 'can not be set under RELAY_PROFILE=graded' }]
      : []),
    // Graded keeps v1's Postgres-only stack (REQ-586).
    ...(parsed.success &&
    profile.ok &&
    profile.profile === 'graded' &&
    parsed.data.RELAY_ADAPTERS === 'redis'
      ? [{ path: 'RELAY_ADAPTERS', message: 'must be postgres under RELAY_PROFILE=graded' }]
      : []),
    ...(parsed.success &&
    parsed.data.RELAY_ADAPTERS === 'redis' &&
    parsed.data.RELAY_REDIS_URL === undefined
      ? [{ path: 'RELAY_REDIS_URL', message: 'is required when RELAY_ADAPTERS=redis' }]
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_OIDC_LOGIN')
      ? oidcIssues(parsed.data)
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_SAML_LOGIN')
      ? samlIssues(parsed.data)
      : []),
    ...(keks !== null && !keks.ok ? keks.issues : []),
    // Signing secrets are sealed under the secrets store's workspace key (REQ-237).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_WEBHOOKS') &&
    !flagOn(profile.flags, 'RELAY_SECRETS')
      ? [{ path: 'RELAY_WEBHOOKS', message: 'needs RELAY_SECRETS=true' }]
      : []),
    // Connection credentials are sealed under the same workspace key (REQ-460).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_CONNECTIONS') &&
    !flagOn(profile.flags, 'RELAY_SECRETS')
      ? [{ path: 'RELAY_CONNECTIONS', message: 'needs RELAY_SECRETS=true' }]
      : []),
    // A binding names secrets in the store, and only the store pins versions (REQ-384).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_SECRET_BINDINGS') &&
    !flagOn(profile.flags, 'RELAY_SECRETS')
      ? [{ path: 'RELAY_SECRET_BINDINGS', message: 'needs RELAY_SECRETS=true' }]
      : []),
    // A budget's spend is read from the cost ledger (REQ-417), so without it every budget reads zero.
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
    // Flags are judged from the cost ledger (REQ-598), so without it there is nothing to judge.
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_SPEND_ANOMALIES') &&
    !flagOn(profile.flags, 'RELAY_COST_LEDGER')
      ? [{ path: 'RELAY_SPEND_ANOMALIES', message: 'needs RELAY_COST_LEDGER=true' }]
      : []),
    // Insights read the cost ledger (REQ-599), so without it there is nothing to read.
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_INSIGHTS') &&
    !flagOn(profile.flags, 'RELAY_COST_LEDGER')
      ? [{ path: 'RELAY_AI_INSIGHTS', message: 'needs RELAY_COST_LEDGER=true' }]
      : []),
    // Only the gateway has the exact-match cache; a workflow's ai_cache would ask nothing (REQ-422).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_CACHE') &&
    !flagOn(profile.flags, 'RELAY_AI_GATEWAY')
      ? [{ path: 'RELAY_AI_CACHE', message: 'needs RELAY_AI_GATEWAY=true' }]
      : []),
    // Wording calls the default route with the run key, which the secrets store seals (REQ-599).
    ...(profile.ok && flagOn(profile.flags, 'RELAY_AI_INSIGHTS_WORDING')
      ? (
          [
            'RELAY_AI_INSIGHTS',
            'RELAY_AI_GATEWAY',
            'RELAY_PROVIDER_CONNECTIONS',
            'RELAY_SECRETS',
          ] as const
        )
          .filter((needed) => !flagOn(profile.flags, needed))
          .map((needed) => ({ path: 'RELAY_AI_INSIGHTS_WORDING', message: `needs ${needed}=true` }))
      : []),
    // An MCP server's credential and allowlist live in a connection (REQ-470).
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_MCP_CLIENT') &&
    !flagOn(profile.flags, 'RELAY_CONNECTIONS')
      ? [{ path: 'RELAY_MCP_CLIENT', message: 'needs RELAY_CONNECTIONS=true' }]
      : []),
    // OAuth2 consent sends the provider back to it (REQ-466); a bad one would refuse every consent.
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_CONNECTIONS') &&
    !flagOn(profile.flags, 'RELAY_SLACK_APPROVALS') &&
    !flagOn(profile.flags, 'RELAY_TEAMS_APPROVALS') &&
    parsed.data.RELAY_PUBLIC_URL !== undefined &&
    publicUrlOf(parsed.data.RELAY_PUBLIC_URL) === null
      ? [PUBLIC_URL_ISSUE]
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_SLACK_APPROVALS')
      ? slackIssues(parsed.data, profile.flags)
      : []),
    ...(parsed.success && profile.ok && profile.profile === 'production'
      ? signInProviderIssues(parsed.data, profile.flags)
      : []),
    // Half a Turnstile pair would show a widget nothing checks, or check tokens nobody sends.
    ...(parsed.success &&
    (parsed.data.RELAY_TURNSTILE_SITE_KEY === undefined) !==
      (parsed.data.RELAY_TURNSTILE_SECRET === undefined)
      ? [
          {
            path:
              parsed.data.RELAY_TURNSTILE_SITE_KEY === undefined
                ? 'RELAY_TURNSTILE_SITE_KEY'
                : 'RELAY_TURNSTILE_SECRET',
            message: 'set RELAY_TURNSTILE_SITE_KEY and RELAY_TURNSTILE_SECRET together',
          },
        ]
      : []),
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_BILLING') &&
    parsed.data.STRIPE_WEBHOOK_SECRET === undefined
      ? [{ path: 'STRIPE_WEBHOOK_SECRET', message: 'is required when RELAY_BILLING=true' }]
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_BILLING')
      ? checkoutIssues(parsed.data)
      : []),
    ...(parsed.success &&
    profile.ok &&
    parsed.data.STRIPE_METER_EVENTS !== undefined &&
    (!flagOn(profile.flags, 'RELAY_BILLING') ||
      !flagOn(profile.flags, 'RELAY_USAGE_METERING') ||
      parsed.data.STRIPE_SECRET_KEY === undefined)
      ? [
          {
            path: 'STRIPE_METER_EVENTS',
            message: 'needs RELAY_BILLING=true, RELAY_USAGE_METERING=true and STRIPE_SECRET_KEY',
          },
        ]
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_EMAIL_APPROVALS')
      ? emailApprovalIssues(parsed.data, profile.flags)
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_DEMO_ACCOUNT')
      ? demoAccountIssues(parsed.data, profile.flags)
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_TEAMS_APPROVALS')
      ? teamsIssues(parsed.data, profile.flags, flagOn(profile.flags, 'RELAY_SLACK_APPROVALS'))
      : []),
    ...(parsed.success ? otlpIssues(parsed.data) : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_KNOWLEDGE_BASE')
      ? embeddingIssuesOf(parsed.data)
      : []),
    ...(parsed.success ? sentryIssues(parsed.data) : []),
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_GATEWAY_KEYS') &&
    !flagOn(profile.flags, 'RELAY_PROVIDER_CONNECTIONS')
      ? [
          {
            path: 'RELAY_PROVIDER_CONNECTIONS',
            message: 'is required with RELAY_GATEWAY_KEYS=true',
          },
        ]
      : []),
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_PROVIDER_CONNECTIONS') &&
    !flagOn(profile.flags, 'RELAY_AI_GATEWAY')
      ? [{ path: 'RELAY_AI_GATEWAY', message: 'is required with RELAY_PROVIDER_CONNECTIONS=true' }]
      : []),
    ...(profile.ok && flagOn(profile.flags, 'RELAY_SANDBOX_LIVE_AI')
      ? (['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS'] as const)
          .filter((name) => !flagOn(profile.flags, name))
          .map((name) => ({ path: name, message: 'is required with RELAY_SANDBOX_LIVE_AI=true' }))
      : []),
    ...(profile.ok &&
    flagOn(profile.flags, 'RELAY_PROVIDER_CONNECTIONS') &&
    !signInOn(profile.flags)
      ? [
          {
            path: 'RELAY_PROVIDER_CONNECTIONS',
            message: 'needs RELAY_LOCAL_LOGIN, RELAY_OIDC_LOGIN or RELAY_SAML_LOGIN',
          },
        ]
      : []),
    ...(parsed.success &&
    profile.ok &&
    flagOn(profile.flags, 'RELAY_AI_GATEWAY') &&
    parsed.data.AI_GATEWAY_ADMIN_URL !== undefined &&
    !secureGatewayAdminUrl(
      new URL(parsed.data.AI_GATEWAY_ADMIN_URL),
      parsed.data.AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN,
    )
      ? [
          {
            path: 'AI_GATEWAY_ADMIN_URL',
            message: 'needs HTTPS, loopback HTTP or the trusted local admin origin',
          },
        ]
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_AI_GATEWAY')
      ? (['AI_GATEWAY_ADMIN_URL', 'AI_GATEWAY_ADMIN_TOKEN'] as const)
          .filter((name) => parsed.data[name] === undefined)
          .map((name) => ({ path: name, message: 'is required with RELAY_AI_GATEWAY=true' }))
      : []),
    ...(parsed.success && profile.ok && flagOn(profile.flags, 'RELAY_BYOK')
      ? (['RELAY_BYOK_GATEWAY_URL', 'RELAY_BYOK_GATEWAY_KEY', 'RELAY_BYOK_MODELS'] as const)
          .filter((name) => parsed.data[name] === undefined)
          .map((name) => ({ path: name, message: 'is required with RELAY_BYOK=true' }))
      : []),
  ];
  if (!parsed.success || !profile.ok || issues.length > 0) {
    const lines = issues.map((i) => `${i.path}: ${i.message}`);
    throw new ConfigError(
      [...new Set(issues.map((i) => i.path))],
      `invalid api config\n  ${lines.join('\n  ')}`,
    );
  }
  const e = parsed.data;
  // Retention and the trial's sweep both delete through it (REQ-218); one pool serves both.
  const purgeDatabase: DatabasePoolConfig | null =
    e.DATABASE_PURGE_URL === undefined
      ? null
      : {
          connectionString: e.DATABASE_PURGE_URL,
          // Each job runs one batch at a time.
          max: 2,
          applicationName: 'relay-purge',
          statementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS,
          idleInTransactionTimeoutMs: e.DATABASE_IDLE_TX_TIMEOUT_MS,
          lockTimeoutMs: e.DATABASE_LOCK_TIMEOUT_MS,
        };
  const errors = errorReportingConfig(e, profile.profile);
  return Object.freeze({
    nodeEnv: e.NODE_ENV,
    profile: profile.profile,
    flags:
      tenancy?.ok === true && tenancy.flag !== null
        ? [...profile.flags, tenancy.flag]
        : profile.flags,
    tenancy: multi ? 'multi' : 'single',
    operatorUserIds: multi ? [...new Set(e.RELAY_OPERATOR_USER_IDS?.split(',') ?? [])] : [],
    log: { level: e.LOG_LEVEL },
    stepCeiling: e.ENGINE_MAX_STEPS_CEILING,
    retry: {
      httpMaxRetries: e.HTTP_MAX_RETRIES,
      retryBaseMs: e.RETRY_BASE_MS,
      retryCapMs: e.RETRY_CAP_MS,
    },
    database: {
      connectionString: e.DATABASE_URL,
      max: e.DATABASE_POOL_MAX,
      applicationName: 'relay-api',
      statementTimeoutMs: e.DATABASE_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: e.DATABASE_IDLE_TX_TIMEOUT_MS,
      lockTimeoutMs: e.DATABASE_LOCK_TIMEOUT_MS,
    },
    holdCapMs: e.DATABASE_HOLD_CAP_MS === 0 ? null : e.DATABASE_HOLD_CAP_MS,
    http: {
      host: e.RELAY_API_HOST,
      port: e.RELAY_API_PORT,
      drainMs: e.API_DRAIN_MS,
      trustedProxies: e.RELAY_TRUSTED_PROXIES,
    },
    metrics: { host: e.METRICS_HOST, port: e.API_METRICS_PORT },
    auth: {
      relayDemoToken: e.RELAY_DEMO_TOKEN ?? null,
      sessionIdleSeconds: e.RELAY_SESSION_IDLE_MINUTES * 60,
      sessionAbsoluteSeconds: e.RELAY_SESSION_ABSOLUTE_HOURS * 3_600,
      loginThrottle: {
        windowSeconds: e.RELAY_LOGIN_WINDOW_MINUTES * 60,
        maxAttempts: e.RELAY_LOGIN_MAX_ATTEMPTS,
        maxFailures: e.RELAY_LOGIN_MAX_FAILURES,
        lockSeconds: e.RELAY_LOGIN_LOCK_MINUTES * 60,
      },
    },
    settingsEnv: {
      profileFromEnv: Boolean(env['RELAY_PROFILE']),
      ...(env['RELAY_RATE_WINDOW_SECONDS'] === undefined
        ? {}
        : { windowOverride: e.RELAY_RATE_WINDOW_SECONDS }),
      ...(env['RELAY_MAX_READY_JOBS'] === undefined
        ? {}
        : { maxReadyJobsOverride: e.RELAY_MAX_READY_JOBS }),
      overrides: Object.fromEntries(
        Object.values(RUNTIME_SETTINGS)
          .filter(
            (setting) =>
              env[setting.env] !== undefined &&
              (profile.profile === 'production' || setting.section === 'limits'),
          )
          .map((setting) => [setting.key, e[setting.env]]),
      ),
    },
    rateLimits: flagOn(profile.flags, 'RELAY_RATE_LIMITS')
      ? {
          windowSeconds: e.RELAY_RATE_WINDOW_SECONDS,
          limits: {
            hook_ip: e.RELAY_RATE_HOOK_IP,
            hook_workflow: e.RELAY_RATE_HOOK_WORKFLOW,
            api_key: e.RELAY_RATE_API_KEY,
            session: e.RELAY_RATE_SESSION,
            org: e.RELAY_RATE_ORG,
          },
        }
      : null,
    redis:
      e.RELAY_ADAPTERS === 'redis' && e.RELAY_REDIS_URL !== undefined
        ? { url: e.RELAY_REDIS_URL }
        : null,
    aiGateway:
      flagOn(profile.flags, 'RELAY_AI_GATEWAY') &&
      e.AI_GATEWAY_ADMIN_URL !== undefined &&
      e.AI_GATEWAY_ADMIN_TOKEN !== undefined
        ? {
            adminUrl: e.AI_GATEWAY_ADMIN_URL,
            adminToken: e.AI_GATEWAY_ADMIN_TOKEN,
            timeoutMs: e.AI_GATEWAY_TIMEOUT_MS,
            ...(e.AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN === undefined
              ? {}
              : { trustedLocalOrigin: e.AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN }),
          }
        : null,
    teams:
      flagOn(profile.flags, 'RELAY_TEAMS_APPROVALS') &&
      e.RELAY_TEAMS_APP_ID !== undefined &&
      e.RELAY_TEAMS_APP_PASSWORD !== undefined &&
      e.RELAY_TEAMS_TENANT_ID !== undefined &&
      e.RELAY_PUBLIC_URL !== undefined
        ? {
            appId: e.RELAY_TEAMS_APP_ID.toLowerCase(),
            appPassword: e.RELAY_TEAMS_APP_PASSWORD,
            tenantId: e.RELAY_TEAMS_TENANT_ID.toLowerCase(),
            publicUrl: e.RELAY_PUBLIC_URL.replace(/\/+$/, ''),
          }
        : null,
    secrets: keks?.ok === true ? keks.keks : null,
    instance: {
      version: e.RELAY_VERSION ?? null,
      secretsKek:
        keks?.ok !== true
          ? ('off' as const)
          : e.RELAY_SECRETS_KEK_FILE === undefined
            ? ('env' as const)
            : ('file' as const),
      previousKeks: keks?.ok === true ? keks.keks.previous.length : 0,
    },
    oidc: flagOn(profile.flags, 'RELAY_OIDC_LOGIN') ? oidcSettings(e) : null,
    signInProviders: signInProvidersOf(e, profile.profile === 'production'),
    saml: flagOn(profile.flags, 'RELAY_SAML_LOGIN') ? samlSettings(e) : null,
    publicUrl: publicUrlOf(e.RELAY_PUBLIC_URL),
    termsVersion: e.RELAY_TERMS_VERSION,
    accessPolicy: accessPolicyOf(e),
    signup: {
      mode: e.RELAY_SIGNUP,
      turnstile:
        e.RELAY_TURNSTILE_SITE_KEY !== undefined && e.RELAY_TURNSTILE_SECRET !== undefined
          ? {
              siteKey: e.RELAY_TURNSTILE_SITE_KEY,
              secret: e.RELAY_TURNSTILE_SECRET,
              failOpen: e.RELAY_TURNSTILE_FAIL_OPEN,
            }
          : null,
    },
    slack:
      flagOn(profile.flags, 'RELAY_SLACK_APPROVALS') &&
      e.RELAY_SLACK_SIGNING_SECRET !== undefined &&
      e.RELAY_PUBLIC_URL !== undefined
        ? {
            signingSecret: e.RELAY_SLACK_SIGNING_SECRET,
            // The console route is appended to it, so one trailing slash or none reads the same.
            publicUrl: e.RELAY_PUBLIC_URL.replace(/\/+$/, ''),
          }
        : null,
    billing:
      flagOn(profile.flags, 'RELAY_BILLING') && e.STRIPE_WEBHOOK_SECRET !== undefined
        ? {
            webhookSecrets: e.STRIPE_WEBHOOK_SECRET.split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0),
            checkout: checkoutOf(e),
          }
        : null,
    emailApprovals:
      flagOn(profile.flags, 'RELAY_EMAIL_APPROVALS') && e.RELAY_APPROVAL_LINK_SECRET !== undefined
        ? { linkSecret: e.RELAY_APPROVAL_LINK_SECRET }
        : null,
    embeddings: flagOn(profile.flags, 'RELAY_KNOWLEDGE_BASE') ? embeddingsOf(e) : null,
    nlCompilerEnabled: e.NL_COMPILER_ENABLED,
    compilerAi: compilerAiOf(e),
    changeFeed: {
      pollMs: e.RELAY_CHANGE_FEED_POLL_MS,
      retentionSeconds: e.RELAY_RUN_EVENTS_RETENTION_HOURS * 3_600,
      maxStreams: e.RELAY_EVENTS_MAX_STREAMS,
    },
    environment: profile.profile === 'production' ? (e.RELAY_ENVIRONMENT ?? null) : null,
    byok: flagOn(profile.flags, 'RELAY_BYOK') ? byokOf(e) : null,
    demoAccountEmail:
      flagOn(profile.flags, 'RELAY_DEMO_ACCOUNT') && e.RELAY_DEMO_ACCOUNT_EMAIL !== undefined
        ? e.RELAY_DEMO_ACCOUNT_EMAIL.toLowerCase()
        : null,
    demo: flagOn(profile.flags, 'RELAY_HOSTED_DEMO')
      ? {
          workflowIds: e.RELAY_DEMO_WORKFLOWS,
          startsPerHour: e.RELAY_DEMO_STARTS_PER_HOUR,
          activeRuns: e.RELAY_DEMO_ACTIVE_RUNS,
          visitorsPerAddressHour: e.RELAY_DEMO_VISITORS_PER_HOUR,
          visitorSeconds: e.RELAY_DEMO_VISITOR_HOURS * 3_600,
          sweepMs: e.RELAY_DEMO_SWEEP_SECONDS * 1_000,
          purgeDatabase,
        }
      : null,
    limits: flagOn(profile.flags, 'RELAY_ENFORCE_LIMITS')
      ? {
          queueTtlSeconds: e.RELAY_QUEUE_TTL_SECONDS,
          sweepMs: e.RELAY_LIMITS_SWEEP_SECONDS * 1_000,
        }
      : null,
    maxReadyJobs: flagOn(profile.flags, 'RELAY_QUEUE_ADMISSION') ? e.RELAY_MAX_READY_JOBS : null,
    maxHeldRuns: flagOn(profile.flags, 'RELAY_INTAKE_HOLD') ? e.RELAY_MAX_HELD_RUNS : null,
    priorityOffsetMs: flagOn(profile.flags, 'RELAY_PRIORITY')
      ? e.RELAY_PRIORITY_OFFSET_SECONDS * 1_000
      : null,
    retention: flagOn(profile.flags, 'RELAY_RETENTION')
      ? {
          batch: e.RELAY_PURGE_BATCH,
          everyMs: e.RELAY_PURGE_EVERY_SECONDS * 1_000,
          purgeDatabase,
        }
      : null,
    usageMetering: flagOn(profile.flags, 'RELAY_USAGE_METERING')
      ? {
          everyMs: e.RELAY_USAGE_ROLLUP_EVERY_SECONDS * 1_000,
          meters:
            flagOn(profile.flags, 'RELAY_BILLING') &&
            e.STRIPE_SECRET_KEY !== undefined &&
            e.STRIPE_METER_EVENTS !== undefined
              ? { secretKey: e.STRIPE_SECRET_KEY, events: meterEventsOf(e.STRIPE_METER_EVENTS) }
              : null,
        }
      : null,
    bulk:
      profile.profile === 'production'
        ? { maxRuns: e.RELAY_BULK_MAX_RUNS, ratePerSecond: e.RELAY_BULK_RATE_PER_SECOND }
        : null,
    otel: {
      enabled: e.OTEL_ENABLED,
      ...otelTarget(e),
    },
    errors,
    telemetry: {
      tracing: e.OTEL_ENABLED,
      otlpPreset: e.RELAY_OTLP_PRESET ?? null,
      errorReporting: errors !== null,
      errorEnvironment: errors?.environment ?? null,
    },
  });
}

type ApiEnv = z.infer<typeof API_ENV_SCHEMA>;

export interface ByokConfig {
  readonly gatewayUrl: string;
  readonly gatewayKey: string;
  readonly models: readonly string[];
  readonly callsPerHour: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly maxTokens: number;
}

/** Load refused RELAY_BYOK without its three variables, so this is null only with the flag off. */
function byokOf(e: ApiEnv): ByokConfig | null {
  if (
    e.RELAY_BYOK_GATEWAY_URL === undefined ||
    e.RELAY_BYOK_GATEWAY_KEY === undefined ||
    e.RELAY_BYOK_MODELS === undefined
  ) {
    return null;
  }
  return {
    gatewayUrl: e.RELAY_BYOK_GATEWAY_URL.replace(/\/+$/, ''),
    gatewayKey: e.RELAY_BYOK_GATEWAY_KEY,
    models: e.RELAY_BYOK_MODELS,
    callsPerHour: e.RELAY_BYOK_CALLS_PER_HOUR,
    concurrency: e.RELAY_BYOK_CONCURRENCY,
    timeoutMs: e.RELAY_BYOK_TIMEOUT_MS,
    maxTokens: e.RELAY_BYOK_MAX_TOKENS,
  };
}

/** Knowledge base embeddings (REQ-475): checked only with the flag on, so stray values are inert. */
function embeddingIssuesOf(e: ApiEnv): { path: string; message: string }[] {
  const res = embeddingsSettings(e);
  return res.ok ? [] : res.issues;
}

function embeddingsOf(e: ApiEnv): EmbeddingsEnv | null {
  const res = embeddingsSettings(e);
  return res.ok ? res.env : null;
}

/** The compiler's model, or null when the compiler is off; load refused anything missing. */
function compilerAiOf(e: ApiEnv): ApiConfig['compilerAi'] {
  if (!e.NL_COMPILER_ENABLED || e.AI_MODEL === undefined) return null;
  if (e.NL_COMPILER_AI === 'recorded') {
    if (e.NL_COMPILER_RECORDINGS_FILE === undefined) return null;
    return {
      mode: 'recorded',
      model: e.AI_MODEL,
      recordingsFile: e.NL_COMPILER_RECORDINGS_FILE,
      timeoutMs: e.AI_TIMEOUT_MS,
      maxTokens: e.AI_MAX_TOKENS,
      questions: e.NL_COMPILER_QUESTIONS,
    };
  }
  if (e.AI_API_KEY === undefined) return null;
  return {
    mode: 'direct',
    baseUrl: e.AI_BASE_URL,
    model: e.AI_MODEL,
    apiKey: e.AI_API_KEY,
    timeoutMs: e.AI_TIMEOUT_MS,
    maxTokens: e.AI_MAX_TOKENS,
    recordTo: e.NL_COMPILER_RECORD_TO ?? null,
    questions: e.NL_COMPILER_QUESTIONS,
  };
}
const OIDC_VARIABLES = [
  'RELAY_OIDC_ISSUER',
  'RELAY_OIDC_CLIENT_ID',
  'RELAY_OIDC_CLIENT_SECRET',
  'RELAY_OIDC_REDIRECT_URL',
] as const;
export const OIDC_CALLBACK_PATH = '/auth/oidc/callback';

/** Whether any way of signing in to a session is on: a password, OIDC or SAML (REQ-211, REQ-737). */
export function signInOn(flags: Parameters<typeof flagOn>[0]): boolean {
  return (
    flagOn(flags, 'RELAY_LOCAL_LOGIN') ||
    flagOn(flags, 'RELAY_OIDC_LOGIN') ||
    flagOn(flags, 'RELAY_SAML_LOGIN')
  );
}
export const SAML_ACS_PATH = '/auth/saml/acs';
export const SAML_METADATA_PATH = '/auth/saml/metadata';
const SAML_VARIABLES = [
  'RELAY_SAML_ENTRY_POINT',
  'RELAY_SAML_IDP_ISSUER',
  'RELAY_SAML_IDP_CERT',
  'RELAY_PUBLIC_URL',
] as const;
function samlIssues(e: ApiEnv): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = SAML_VARIABLES.filter(
    (name) => e[name] === undefined,
  ).map((name) => ({
    path: name,
    message: 'is required when RELAY_SAML_LOGIN=true',
  }));
  if (e.RELAY_PUBLIC_URL !== undefined && publicUrlOf(e.RELAY_PUBLIC_URL) === null) {
    issues.push(PUBLIC_URL_ISSUE);
  }
  if (e.RELAY_SAML_ENTRY_POINT !== undefined) {
    const entry = new URL(e.RELAY_SAML_ENTRY_POINT);
    if (!secureOrLoopback(entry) || entry.hash !== '') {
      issues.push({
        path: 'RELAY_SAML_ENTRY_POINT',
        message: 'must be an https URL (http only on localhost), with no fragment',
      });
    }
  }
  if (e.RELAY_SAML_IDP_CERT !== undefined) {
    const certs = samlCerts(e.RELAY_SAML_IDP_CERT);
    if (certs.length === 0 || certs.length > 4) {
      issues.push({
        path: 'RELAY_SAML_IDP_CERT',
        message: 'must hold one to four PEM certificates (or public keys) that parse',
      });
    }
  }
  if (e.RELAY_SAML_MFA === 'context' && samlContexts(e).length === 0) {
    issues.push({
      path: 'RELAY_SAML_MFA_CONTEXTS',
      message: 'must list at least one AuthnContextClassRef when RELAY_SAML_MFA=context',
    });
  }
  return issues;
}

function samlContexts(e: ApiEnv): readonly string[] {
  if (e.RELAY_SAML_MFA_CONTEXTS === undefined) return DEFAULT_SAML_MFA_CONTEXTS;
  return e.RELAY_SAML_MFA_CONTEXTS.split(',')
    .map((c) => c.trim())
    .filter((c) => c !== '');
}

function samlSettings(e: ApiEnv): SamlSettings {
  // samlIssues has refused a config without these, so they are present here.
  const publicUrl = publicUrlOf(e.RELAY_PUBLIC_URL);
  const { RELAY_SAML_ENTRY_POINT, RELAY_SAML_IDP_ISSUER, RELAY_SAML_IDP_CERT } = e;
  if (
    publicUrl === null ||
    RELAY_SAML_ENTRY_POINT === undefined ||
    RELAY_SAML_IDP_ISSUER === undefined ||
    RELAY_SAML_IDP_CERT === undefined
  ) {
    throw new ConfigError([...SAML_VARIABLES], 'invalid api config: SAML settings missing');
  }
  return {
    entryPoint: new URL(RELAY_SAML_ENTRY_POINT),
    idpIssuer: RELAY_SAML_IDP_ISSUER,
    idpCerts: samlCerts(RELAY_SAML_IDP_CERT),
    spEntityId: e.RELAY_SAML_SP_ENTITY_ID ?? `${publicUrl}${SAML_METADATA_PATH}`,
    acsUrl: new URL(`${publicUrl}${SAML_ACS_PATH}`),
    mfa: e.RELAY_SAML_MFA,
    mfaContexts: samlContexts(e),
    ...(e.RELAY_SAML_EMAIL_ATTRIBUTE === undefined
      ? {}
      : { emailAttribute: e.RELAY_SAML_EMAIL_ATTRIBUTE }),
    ...(e.RELAY_SAML_NAME_ATTRIBUTE === undefined
      ? {}
      : { nameAttribute: e.RELAY_SAML_NAME_ATTRIBUTE }),
  };
}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ProviderClientSettings {
  readonly clientId: string;
  readonly clientSecret: string;
  /** RELAY_PUBLIC_URL + /auth/{provider}/callback, as registered with the provider. */
  readonly redirectUrl: string;
  readonly timeoutMs: number;
}

const SIGN_IN_PROVIDER_VARS = {
  google: ['RELAY_GOOGLE_CLIENT_ID', 'RELAY_GOOGLE_CLIENT_SECRET'],
  github: ['RELAY_GITHUB_CLIENT_ID', 'RELAY_GITHUB_CLIENT_SECRET'],
} as const;

/** A provider half-configured, or with nowhere to send the person back, fails at startup. */
function signInProviderIssues(
  e: ApiEnv,
  flags: readonly ResolvedFlag[],
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  // Both would find people by Google's issuer, and the personal route skips the SSO's
  // Workspace-domain, MFA and group-role checks (D-2134).
  if (
    e.RELAY_GOOGLE_CLIENT_ID !== undefined &&
    flagOn(flags, 'RELAY_OIDC_LOGIN') &&
    (e.RELAY_OIDC_PRESET === 'google' ||
      e.RELAY_OIDC_ISSUER?.replace(/\/+$/, '') === 'https://accounts.google.com')
  ) {
    issues.push({
      path: 'RELAY_GOOGLE_CLIENT_ID',
      message: 'cannot be set while RELAY_OIDC_LOGIN signs in through Google',
    });
  }
  for (const [id, secret] of Object.values(SIGN_IN_PROVIDER_VARS)) {
    if ((e[id] === undefined) !== (e[secret] === undefined)) {
      issues.push({
        path: e[id] === undefined ? id : secret,
        message: `is required with ${e[id] === undefined ? secret : id}`,
      });
    } else if (e[id] !== undefined && publicUrlOf(e.RELAY_PUBLIC_URL) === null) {
      issues.push({ path: 'RELAY_PUBLIC_URL', message: `must be an https URL when ${id} is set` });
    }
  }
  return issues;
}

function signInProvidersOf(e: ApiEnv, production: boolean): ApiConfig['signInProviders'] {
  const base = publicUrlOf(e.RELAY_PUBLIC_URL);
  const one = (name: 'google' | 'github'): ProviderClientSettings | null => {
    const [idVar, secretVar] = SIGN_IN_PROVIDER_VARS[name];
    const clientId = e[idVar];
    const clientSecret = e[secretVar];
    if (!production || base === null || clientId === undefined || clientSecret === undefined) {
      return null;
    }
    return {
      clientId,
      clientSecret,
      redirectUrl: `${base}/auth/${name}/callback`,
      timeoutMs: e.RELAY_OIDC_TIMEOUT_MS,
    };
  };
  return { google: one('google'), github: one('github') };
}

function accessPolicyInput(e: {
  readonly RELAY_ACCESS_MODE?: string | undefined;
  readonly RELAY_ACCESS_DOMAINS: string;
  readonly RELAY_ACCESS_DEFAULT_ROLE: string;
}) {
  return {
    mode: e.RELAY_ACCESS_MODE,
    domains: e.RELAY_ACCESS_DOMAINS.split(',')
      .map((d) => d.trim())
      .filter((d) => d !== ''),
    default_role: e.RELAY_ACCESS_DEFAULT_ROLE,
  };
}

/** RELAY_ACCESS_MODE's policy (REQ-729), checked at load by the schema; null when unset. */
function accessPolicyOf(e: Parameters<typeof accessPolicyInput>[0]): AccessPolicyWrite | null {
  return e.RELAY_ACCESS_MODE === undefined ? null : AccessPolicyWrite.parse(accessPolicyInput(e));
}

/**
 * RELAY_PUBLIC_URL without a trailing slash, or null when unset or unusable. Unusable is refused
 * at load whenever a feature that needs it is on (PUBLIC_URL_ISSUE), so null means unset there.
 */
function publicUrlOf(raw: string | undefined): string | null {
  const url = raw === undefined ? null : URL.parse(raw);
  if (url === null || !secureOrLoopback(url) || url.search !== '' || url.hash !== '') return null;
  return url.href.replace(/\/+$/, '');
}

/** `runs=relay_runs,steps=relay_steps` to a map; the schema's regex already checked the shape. */
function meterEventsOf(raw: string): Partial<Record<'runs' | 'steps' | 'ai_spend_micros', string>> {
  const out: Partial<Record<'runs' | 'steps' | 'ai_spend_micros', string>> = {};
  for (const pair of raw.split(',')) {
    const [meter, name] = pair.split('=');
    if (name === undefined) continue;
    if (meter === 'runs' || meter === 'steps' || meter === 'ai_spend_micros') out[meter] = name;
  }
  return out;
}

function checkoutOf(e: {
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly STRIPE_TEAM_PRICE_ID?: string | undefined;
  readonly STRIPE_TEAM_YEARLY_PRICE_ID?: string | undefined;
  readonly RELAY_PUBLIC_URL?: string | undefined;
}) {
  const base = publicUrlOf(e.RELAY_PUBLIC_URL);
  return e.STRIPE_SECRET_KEY === undefined || e.STRIPE_TEAM_PRICE_ID === undefined || base === null
    ? null
    : {
        secretKey: e.STRIPE_SECRET_KEY,
        teamPriceId: e.STRIPE_TEAM_PRICE_ID,
        teamYearlyPriceId: e.STRIPE_TEAM_YEARLY_PRICE_ID ?? null,
        returnUrl: `${base}/console/#/billing`,
      };
}

/** Checkout needs its key, the plan's price and a URL to send the browser back to (REQ-771). */
function checkoutIssues(e: {
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly STRIPE_TEAM_PRICE_ID?: string | undefined;
  readonly STRIPE_TEAM_YEARLY_PRICE_ID?: string | undefined;
  readonly RELAY_PUBLIC_URL?: string | undefined;
}): { path: string; message: string }[] {
  const yearly = e.STRIPE_TEAM_YEARLY_PRICE_ID;
  if (
    yearly !== undefined &&
    (e.STRIPE_TEAM_PRICE_ID === undefined || yearly === e.STRIPE_TEAM_PRICE_ID)
  ) {
    return [
      {
        path: 'STRIPE_TEAM_YEARLY_PRICE_ID',
        message: 'needs STRIPE_TEAM_PRICE_ID, and must be a different price',
      },
    ];
  }
  if (e.STRIPE_SECRET_KEY === undefined) {
    return e.STRIPE_TEAM_PRICE_ID === undefined
      ? []
      : [{ path: 'STRIPE_SECRET_KEY', message: 'is required with STRIPE_TEAM_PRICE_ID' }];
  }
  return [
    ...(e.STRIPE_TEAM_PRICE_ID === undefined
      ? [{ path: 'STRIPE_TEAM_PRICE_ID', message: 'is required with STRIPE_SECRET_KEY' }]
      : []),
    ...(publicUrlOf(e.RELAY_PUBLIC_URL) === null ? [PUBLIC_URL_ISSUE] : []),
  ];
}

const PUBLIC_URL_ISSUE = {
  path: 'RELAY_PUBLIC_URL',
  message: 'must be an https URL (http only on localhost), with no query or fragment',
};

/** https, or http on a loopback host only, for a provider or callback on the same machine. */
function secureOrLoopback(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
}

/** Email approval links (REQ-464) are confirmed by a signed-in person, checked by a shared secret. */
/** The demo account needs its email and the local login it signs in through (REQ-652). */
function demoAccountIssues(
  e: ApiEnv,
  flags: readonly ResolvedFlag[],
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  if (e.RELAY_DEMO_ACCOUNT_EMAIL === undefined) {
    issues.push({
      path: 'RELAY_DEMO_ACCOUNT_EMAIL',
      message: 'is required when RELAY_DEMO_ACCOUNT=true',
    });
  }
  if (!flagOn(flags, 'RELAY_LOCAL_LOGIN')) {
    issues.push({ path: 'RELAY_DEMO_ACCOUNT', message: 'needs RELAY_LOCAL_LOGIN=true' });
  }
  return issues;
}

function emailApprovalIssues(
  e: ApiEnv,
  flags: readonly ResolvedFlag[],
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  if (e.RELAY_APPROVAL_LINK_SECRET === undefined) {
    issues.push({
      path: 'RELAY_APPROVAL_LINK_SECRET',
      message: 'is required when RELAY_EMAIL_APPROVALS=true',
    });
  }
  if (!signInOn(flags)) {
    issues.push({
      path: 'RELAY_EMAIL_APPROVALS',
      message: 'needs RELAY_LOCAL_LOGIN=true, RELAY_OIDC_LOGIN=true or RELAY_SAML_LOGIN=true',
    });
  }
  return issues;
}

/**
 * Slack approvals (REQ-461): a click decides as a linked person, so someone must be able to sign
 * in to link; the message reaches Slack through an outbound webhook endpoint.
 */
function slackIssues(
  e: ApiEnv,
  flags: readonly ResolvedFlag[],
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = (
    ['RELAY_SLACK_SIGNING_SECRET', 'RELAY_PUBLIC_URL'] as const
  )
    .filter((name) => e[name] === undefined)
    .map((name) => ({ path: name, message: 'is required when RELAY_SLACK_APPROVALS=true' }));
  if (e.RELAY_PUBLIC_URL !== undefined && publicUrlOf(e.RELAY_PUBLIC_URL) === null) {
    issues.push(PUBLIC_URL_ISSUE);
  }
  if (!signInOn(flags)) {
    issues.push({
      path: 'RELAY_SLACK_APPROVALS',
      message: 'needs RELAY_LOCAL_LOGIN=true, RELAY_OIDC_LOGIN=true or RELAY_SAML_LOGIN=true',
    });
  }
  if (!flagOn(flags, 'RELAY_WEBHOOKS')) {
    issues.push({ path: 'RELAY_SLACK_APPROVALS', message: 'needs RELAY_WEBHOOKS=true' });
  }
  return issues;
}

/**
 * Teams approvals (REQ-462): like Slack's, a press decides as a linked person, so someone must be
 * able to sign in; the bot's app registration and tenant are required. The public URL issue is
 * raised once when Slack approvals already raise it.
 */
function teamsIssues(
  e: ApiEnv,
  flags: readonly ResolvedFlag[],
  slackOn: boolean,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = (
    [
      'RELAY_TEAMS_APP_ID',
      'RELAY_TEAMS_APP_PASSWORD',
      'RELAY_TEAMS_TENANT_ID',
      'RELAY_PUBLIC_URL',
    ] as const
  )
    .filter((name) => e[name] === undefined && !(slackOn && name === 'RELAY_PUBLIC_URL'))
    .map((name) => ({ path: name, message: 'is required when RELAY_TEAMS_APPROVALS=true' }));
  if (!slackOn && e.RELAY_PUBLIC_URL !== undefined && publicUrlOf(e.RELAY_PUBLIC_URL) === null) {
    issues.push(PUBLIC_URL_ISSUE);
  }
  if (!signInOn(flags)) {
    issues.push({
      path: 'RELAY_TEAMS_APPROVALS',
      message: 'needs RELAY_LOCAL_LOGIN=true, RELAY_OIDC_LOGIN=true or RELAY_SAML_LOGIN=true',
    });
  }
  if (!flagOn(flags, 'RELAY_WEBHOOKS')) {
    issues.push({ path: 'RELAY_TEAMS_APPROVALS', message: 'needs RELAY_WEBHOOKS=true' });
  }
  return issues;
}

function oidcIssues(e: ApiEnv): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = OIDC_VARIABLES.filter(
    // A preset supplies the issuer, so only then may it be left out (REQ-472).
    (name) =>
      e[name] === undefined && !(name === 'RELAY_OIDC_ISSUER' && e.RELAY_OIDC_PRESET !== undefined),
  ).map((name) => ({
    path: name,
    message: 'is required when RELAY_OIDC_LOGIN=true',
  }));
  issues.push(...presetIssues(e));
  if (e.RELAY_OIDC_ISSUER !== undefined) {
    const issuer = new URL(e.RELAY_OIDC_ISSUER);
    if (!secureOrLoopback(issuer) || issuer.search !== '' || issuer.hash !== '') {
      issues.push({
        path: 'RELAY_OIDC_ISSUER',
        message: 'must be an https URL (http only on localhost), with no query or fragment',
      });
    }
  }
  if (e.RELAY_OIDC_REDIRECT_URL !== undefined) {
    const redirect = new URL(e.RELAY_OIDC_REDIRECT_URL);
    if (
      !secureOrLoopback(redirect) ||
      redirect.pathname !== OIDC_CALLBACK_PATH ||
      redirect.search !== '' ||
      redirect.hash !== ''
    ) {
      issues.push({
        path: 'RELAY_OIDC_REDIRECT_URL',
        message: `must be the api's https URL ending in ${OIDC_CALLBACK_PATH} (http only on localhost)`,
      });
    }
  }
  return issues;
}

function presetIssues(e: ApiEnv): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const preset = e.RELAY_OIDC_PRESET;
  if (preset !== undefined) {
    const found = presetIssuer({
      preset,
      issuer: e.RELAY_OIDC_ISSUER,
      tenant: e.RELAY_OIDC_TENANT,
      domain: e.RELAY_OIDC_DOMAIN,
    });
    if (!found.ok) issues.push({ path: found.path, message: found.message });
  }
  if (e.RELAY_OIDC_HOSTED_DOMAIN !== undefined && preset !== 'google')
    issues.push({
      path: 'RELAY_OIDC_HOSTED_DOMAIN',
      message: 'is the Google Workspace domain, so it needs RELAY_OIDC_PRESET=google',
    });
  else if (e.RELAY_OIDC_HOSTED_DOMAIN !== undefined && !HOSTNAME.test(e.RELAY_OIDC_HOSTED_DOMAIN))
    issues.push({
      path: 'RELAY_OIDC_HOSTED_DOMAIN',
      message: 'must be a domain name, such as acme.example',
    });
  if (e.RELAY_OIDC_GROUP_ROLES !== undefined) {
    if (preset === 'google')
      issues.push({
        path: 'RELAY_OIDC_GROUP_ROLES',
        message: "can't be used with RELAY_OIDC_PRESET=google: Google ID tokens carry no groups",
      });
    else if (parseGroupRoles(e.RELAY_OIDC_GROUP_ROLES) === null)
      issues.push({
        path: 'RELAY_OIDC_GROUP_ROLES',
        message:
          'must be a JSON object of 1 to 100 group names or ids to admin, editor, approver or viewer',
      });
  }
  return issues;
}

function oidcSettings(e: ApiEnv): NonNullable<ApiConfig['oidc']> {
  // oidcIssues has refused a config without these, so they are present here.
  const { RELAY_OIDC_CLIENT_ID, RELAY_OIDC_CLIENT_SECRET, RELAY_OIDC_REDIRECT_URL } = e;
  const preset = e.RELAY_OIDC_PRESET;
  const fromPreset =
    preset === undefined
      ? undefined
      : presetIssuer({
          preset,
          issuer: e.RELAY_OIDC_ISSUER,
          tenant: e.RELAY_OIDC_TENANT,
          domain: e.RELAY_OIDC_DOMAIN,
        });
  const RELAY_OIDC_ISSUER = fromPreset?.ok === true ? fromPreset.issuer : e.RELAY_OIDC_ISSUER;
  const groupRoles =
    e.RELAY_OIDC_GROUP_ROLES === undefined ? null : parseGroupRoles(e.RELAY_OIDC_GROUP_ROLES);
  if (
    RELAY_OIDC_ISSUER === undefined ||
    RELAY_OIDC_CLIENT_ID === undefined ||
    RELAY_OIDC_CLIENT_SECRET === undefined ||
    RELAY_OIDC_REDIRECT_URL === undefined
  ) {
    throw new ConfigError([...OIDC_VARIABLES], 'invalid api config: OIDC settings missing');
  }
  const issuer = new URL(RELAY_OIDC_ISSUER);
  return {
    issuer,
    clientId: RELAY_OIDC_CLIENT_ID,
    clientSecret: RELAY_OIDC_CLIENT_SECRET,
    redirectUrl: new URL(RELAY_OIDC_REDIRECT_URL),
    allowInsecure: issuer.protocol === 'http:',
    timeoutMs: e.RELAY_OIDC_TIMEOUT_MS,
    mfa: e.RELAY_OIDC_MFA,
    ...(e.RELAY_OIDC_MAX_AGE_SECONDS === undefined
      ? {}
      : { maxAgeSeconds: e.RELAY_OIDC_MAX_AGE_SECONDS }),
    ...(preset === undefined ? {} : { preset }),
    ...(e.RELAY_OIDC_HOSTED_DOMAIN === undefined
      ? {}
      : { hostedDomain: e.RELAY_OIDC_HOSTED_DOMAIN.toLowerCase() }),
    ...(groupRoles === null ? {} : { groupRoles, groupsClaim: e.RELAY_OIDC_GROUPS_CLAIM }),
  };
}

/** The operator's user tool reads only the database URL, which must be the owner's (REQ-211). */
export function loadUserToolDatabaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  const parsed = API_ENV_SCHEMA.shape.DATABASE_URL.safeParse(env['DATABASE_URL']);
  if (!parsed.success)
    throw new ConfigError(['DATABASE_URL'], 'DATABASE_URL: must be a postgres: URL');
  return parsed.data;
}

/** The user tool's env, read here so the lint rule keeps one place that reads it. */
export function userToolDatabaseUrlFromProcess(): string {
  return loadUserToolDatabaseUrl(process.env);
}

/**
 * The KEKs user-create seals a TOTP secret with, when the env names one as the api's does; null
 * when it names none, and the secret is stored raw (REQ-276).
 */
export function userToolKeksFromProcess(): KekConfigResult | null {
  return toolSealsTotpFromProcess() ? secretsToolKeksFromProcess() : null;
}

/** The api opens sealed TOTP secrets only with RELAY_SECRETS on, so the tools seal only then. */
export function toolSealsTotpFromProcess(): boolean {
  const profile = resolveProfile(process.env, 'api');
  return profile.ok && flagOn(profile.flags, 'RELAY_SECRETS');
}

/** The key tool's NODE_ENV, which picks the key prefix the api will accept (REQ-276). */
export function keyToolNodeEnvFromProcess(): 'development' | 'test' | 'production' {
  const parsed = API_ENV_SCHEMA.shape.NODE_ENV.safeParse(process.env['NODE_ENV']);
  if (!parsed.success)
    throw new ConfigError(['NODE_ENV'], 'NODE_ENV: must be development, test or production');
  return parsed.data;
}

/**
 * The value secret-put stores (REQ-509, D-1713): the file RELAY_SECRET_VALUE_FILE names wins over
 * RELAY_SECRET_VALUE, so it can come from a Docker secret. One trailing newline is dropped from a
 * file. Null when neither gives a value.
 */
export function secretToolValueFromProcess(): string | null {
  const parsed = z
    .object({
      RELAY_SECRET_VALUE: z.string().optional(),
      RELAY_SECRET_VALUE_FILE: z.string().optional(),
    })
    .parse(process.env);
  const file = parsed.RELAY_SECRET_VALUE_FILE;
  const value =
    file !== undefined && file !== ''
      ? readFileSync(file, 'utf8').replace(/\r?\n$/, '')
      : parsed.RELAY_SECRET_VALUE;
  return value === undefined || value === '' ? null : value;
}

/** The KEKs for the rewrap tool, from the same variables the api reads. */
export function secretsToolKeksFromProcess(): KekConfigResult {
  return loadLocalKeks({
    kek: process.env['RELAY_SECRETS_KEK'],
    kekFile: process.env['RELAY_SECRETS_KEK_FILE'],
    previous: process.env['RELAY_SECRETS_KEK_PREVIOUS'],
    orgKeksFile: process.env['RELAY_SECRETS_ORG_KEKS_FILE'],
  });
}

/** The process's env, read here only, so the lint rule has one place to allow. */
export function loadApiConfigFromProcess(): ApiConfig {
  return loadApiConfig(process.env);
}

/** What GET /ops/flags serves: the profile, the flags and the step ceiling runs are held to (REQ-373). */
export function bootFlags(
  config: Pick<ApiConfig, 'profile' | 'flags' | 'stepCeiling'>,
): FlagsResponse {
  return { profile: config.profile, flags: [...config.flags], step_ceiling: config.stepCeiling };
}
