import type { EventBus, RateLimitBuckets } from '@relay/platform';
import { readFileSync } from 'node:fs';
import type { ApprovalExpirySweeper } from '../../src/services/approval-expiry-service.js';
import type { ApprovalReminderSweeper } from '../../src/services/approval-reminder-service.js';
import type { SpendAnomalySweeper } from '../../src/services/spend-anomaly-service.js';
import type { AiDriftSweeper } from '../../src/services/ai-drift-service.js';
import type { InsightDigestSweeper } from '../../src/services/ai-insight-digest-service.js';
import { createLocalKekSealer, createLocalSecretCipher, embedderFor } from '@relay/clients';
import type { Kysely } from 'kysely';
import { pino } from 'pino';
import {
  createApprovalRepository,
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  loadSeeds,
  type Database,
  type RunEvent,
} from '@relay/db';
import { loadCatalogs, type Embedder } from '@relay/engine';
import { flagOn } from '@relay/contract';
import { buildApi, type RelayFastify } from '../../src/app.js';
import type { SlackResponder } from '../../src/routes/slack-interaction-routes.js';
import type { BillingGateway } from '../../src/services/billing-service.js';
import { createBotFrameworkVerifier } from '../../src/lib/bot-framework-token.js';
import { loadApiConfig, purgeDatabaseOf } from '../../src/config.js';
import { catalogFilesFor, omittedNodeTypes } from '../../src/lib/catalog-files.js';
import type { TxtLookup } from '../../src/lib/dns-txt.js';
import type { OrgProviderFactory } from '../../src/lib/org-sso-providers.js';
import { loadTemplates } from '../../src/lib/template-store.js';
import { createGatewayRouteChat } from '../../src/adapters/gateway-chat-client.js';
import { createGatewayAdmin } from '../../src/adapters/gateway-admin-client.js';
import { createOidcProvider, type OidcProvider } from '../../src/lib/oidc-client.js';
import type { SignInProviderClient } from '../../src/lib/sign-in-providers.js';
import type { Logger } from '../../src/observability/logger.js';
import { createApiMetrics, type ApiMetrics } from '../../src/observability/metrics.js';
import { readApiVersion } from '../../src/version.js';
import { byokServiceFor } from '../../src/byok-provider.js';
import type { CompileFn } from '../../src/services/compile-service.js';
import type { ScheduleService } from '../../src/services/schedule-service.js';
import type { BulkProcessor } from '../../src/services/bulk-action-service.js';
import type { RetentionJob } from '../../src/services/retention-service.js';
import type { DemoSweep } from '../../src/services/demo-sweep-service.js';
import type {
  ConnectionProbe,
  ConnectionTokenProbe,
  McpToolsProbe,
} from '../../src/services/connection-service.js';
import type { CodeExchange } from '../../src/services/connection-consent-service.js';
import type { SpecImporter } from '../../src/openapi-import-worker.js';
import type { SpecFetcher } from '../../src/services/integration-service.js';
import {
  wireApi,
  wireDemoSweep,
  wireRetentionJob,
  type EventStreamTuning,
  type WiredApi,
  type Wiring,
} from '../../src/wiring.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

export const TOKEN = 'test-token-'.padEnd(43, 'x');
export const AUTH = { authorization: `Bearer ${TOKEN}` };

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../pack/data/${name}`, import.meta.url), 'utf8'));

export const catalogJson = readPack('node_catalog.json');
export const seedsJson = readPack('seed_workflows.json');

export interface ApiHarness {
  readonly app: RelayFastify;
  readonly tdb: TestDatabase;
  /** For assertions on rows the api wrote. */
  readonly db: Kysely<Database>;
  /** The api's own registry, as main.ts builds it. */
  readonly metrics: ApiMetrics;
  /** Publishes the pack's four seeds, as the migrate step does (D-026). */
  seed(): Promise<void>;
  /** The scheduler main.ts would start, with RELAY_SCHEDULES on (REQ-233); tests fire it by hand. */
  readonly scheduler?: Pick<ScheduleService, 'fireNext' | 'reconcile'>;
  /** The failure router main.ts hands the change feed with RELAY_FAILURE_ROUTING on (REQ-238). */
  readonly failureRouter?: NonNullable<WiredApi['failureRouter']>;
  /** The bulk processor main.ts would start under production (REQ-232); tests tick it by hand. */
  readonly bulkProcessor?: BulkProcessor;
  /** Production with RELAY_APPROVAL_POLICIES: tests call sweep() themselves; nothing starts it. */
  readonly approvalExpiry?: ApprovalExpirySweeper;
  /** Production with RELAY_APPROVAL_POLICIES and RELAY_WEBHOOKS: tests call sweep() themselves. */
  readonly approvalReminders?: ApprovalReminderSweeper;
  /** The child-run router main.ts would start with RELAY_SUBWORKFLOWS on (REQ-285); tests pass it by hand. */
  readonly childRuns?: NonNullable<WiredApi['childRuns']>;
  /** Production with RELAY_SPEND_ANOMALIES: tests call sweep() themselves; nothing starts it. */
  readonly spendAnomalies?: SpendAnomalySweeper;
  /** Production with RELAY_AI_DRIFT: tests call sweep() themselves; nothing starts it. */
  readonly aiDrift?: AiDriftSweeper;
  /** The weekly insight digest job main.ts would start with RELAY_AI_INSIGHTS on (REQ-599). */
  readonly insightDigests?: InsightDigestSweeper;
  /** The retention job main.ts would start with RELAY_RETENTION on (REQ-267); tests pass it by hand. */
  readonly retentionJob?: RetentionJob;
  /** The hosted trial's sweep (REQ-486), built as main.ts does but never started. */
  readonly demoSweep?: DemoSweep;
  close(): Promise<void>;
}

/** `url`'s login, acting as relay_purge for the whole connection (REQ-218). */
function asPurgeRole(url: string): string {
  const u = new URL(url);
  u.searchParams.set('options', '-c role=relay_purge');
  return u.toString();
}

function oidcDep(oidc: OidcProvider | undefined): { oidc?: OidcProvider } {
  return oidc === undefined ? {} : { oidc };
}

/** The api in-process on a fresh test database, wired exactly like main.ts (D-018). */
export async function startApi(
  opts: {
    readonly logger?: Logger;
    readonly compile?: CompileFn;
    /** Replaces the configured embedder (REQ-475). */
    readonly embedder?: Embedder;
    /** Which api model calls spend the operator's key, as main.ts sets in multi mode (REQ-754). */
    readonly operatorKeySpend?: Wiring['operatorKeySpend'];
    readonly connectionProbe?: ConnectionProbe;
    readonly connectionTokenProbe?: ConnectionTokenProbe;
    readonly mcpToolsProbe?: McpToolsProbe;
    readonly connectionCodeExchange?: CodeExchange;
    /** How PUT /integrations imports a spec; the worker thread main.ts uses by default (REQ-493). */
    readonly specImporter?: SpecImporter;
    /** How PUT /integrations fetches a spec URL; the guarded fetcher by default (REQ-493). */
    readonly specFetcher?: SpecFetcher;
    /** Extra env, such as RELAY_PROFILE=production for v2 behaviour. */
    readonly env?: Readonly<Record<string, string>>;
    /** The OIDC provider, built from the config like main.ts unless a test passes one. */
    readonly oidc?: OidcProvider;
    /** Google and GitHub sign-in clients (REQ-722); tests pass fakes. */
    readonly signInProviders?: readonly SignInProviderClient[];
    /** A stand-in for Cloudflare's Turnstile check (REQ-724). */
    readonly signupCaptcha?: NonNullable<NonNullable<Wiring['signup']>['captcha']>;
    /** A Google Workspace domain to require, for a test whose mock issuer can't be Google's. */
    readonly oidcHostedDomain?: string;
    /** TXT answers for org domain proof (REQ-736), so a test never asks real DNS. */
    readonly orgSsoDns?: TxtLookup;
    /** Builds an org's provider (REQ-736), so a test's loopback IdP passes the SSRF guard. */
    readonly orgSsoProviders?: OrgProviderFactory;
    /** Another harness's database, so a second api (a restart, a rotated KEK) shares it. */
    readonly database?: TestDatabase;
    /** The built console to serve under /console/ in browser tests. */
    readonly consoleDir?: string;
    /** `GET /events` timings, shortened by the stream tests (REQ-235). */
    readonly eventStream?: Partial<EventStreamTuning>;
    /** Where Slack replies go (REQ-461); by default they are dropped. */
    readonly slackRespond?: SlackResponder;
    /** Stands in for Stripe behind the billing routes (REQ-771). */
    readonly billingGateway?: BillingGateway;
    /** Serves the Bot Framework metadata and keys (REQ-462); by default nothing is reachable. */
    readonly teamsFetchJson?: (url: string, signal: AbortSignal) => Promise<unknown>;
    /** false leaves DATABASE_PURGE_URL unset; by default the test login acts as relay_purge. */
    readonly purgeLogin?: boolean;
    /** Redis buckets for RELAY_ADAPTERS=redis (REQ-587), built by the test as main.ts would. */
    readonly redisRateLimitBuckets?: RateLimitBuckets;
    /** Fans the run feed out over Redis (REQ-587a), as main.ts does with RELAY_ADAPTERS=redis. */
    readonly fanOutEvents?: (postgres: EventBus<RunEvent>) => EventBus<RunEvent>;
  } = {},
): Promise<ApiHarness> {
  const tdb = opts.database ?? (await createTestDatabase());
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: tdb.url,
    RELAY_DEMO_TOKEN: TOKEN,
    // The test login owns the database, so it may act as relay_purge, as a purge login would.
    ...(opts.purgeLogin === false ? {} : { DATABASE_PURGE_URL: asPurgeRole(tdb.url) }),
    // Production turns the demo token off by default (REQ-276); the tests drive the api with it
    // unless they say otherwise.
    ...(opts.env?.['RELAY_PROFILE'] === 'production' ? { RELAY_DEMO_TOKEN_DISABLED: 'false' } : {}),
    ...opts.env,
  });
  const pool = createPool(config.database, { onIdleClientError: () => undefined });
  const db = createDb(pool);
  const metrics = createApiMetrics({
    pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    approvalsPending: () => createApprovalRepository(db).countPending(),
    log: pino({ level: 'silent' }),
  });
  // As main.ts does: its own pool, acting as relay_purge (REQ-218).
  const purgeDatabase = purgeDatabaseOf(config);
  const purgePool =
    purgeDatabase === null
      ? null
      : createPool(purgeDatabase, { onIdleClientError: () => undefined });
  const purgeDb = purgePool === null ? undefined : createDb(purgePool);
  // As main.ts does with DATABASE_HOLD_CAP_MS set: a one-connection pool for the cap's cancel.
  const holdCapPool =
    config.holdCapMs === null
      ? null
      : createPool({ ...config.database, max: 1 }, { onIdleClientError: () => undefined });
  // As main.ts does: extension types no worker runs under these flags are left out (REQ-494, REQ-285).
  const omitNodeTypes = omittedNodeTypes(config.flags);
  const catalogs = loadCatalogs(catalogJson, {
    extension: flagOn(config.flags, 'RELAY_EXT_CATALOG'),
    omitNodeTypes,
  });
  const wired = wireApi({
    db,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: config.stepCeiling,
    retryRule: config.retry,
    catalogFiles: catalogFilesFor(catalogJson, catalogs.extension !== null, omitNodeTypes),
    // As main.ts does: the checked-in templates, with RELAY_TEMPLATES on (REQ-341).
    ...(config.profile === 'production' && flagOn(config.flags, 'RELAY_TEMPLATES')
      ? { templates: loadTemplates(new URL('../../../../templates/', import.meta.url)) }
      : {}),
    logger: opts.logger ?? pino({ level: 'silent' }),
    state: { draining: false },
    metrics,
    flags: { profile: config.profile, flags: [...config.flags] },
    sessionLifetimes: {
      idleSeconds: config.auth.sessionIdleSeconds,
      absoluteSeconds: config.auth.sessionAbsoluteSeconds,
    },
    loginThrottle: config.auth.loginThrottle,
    demoAccountEmail: config.demoAccountEmail,
    rateLimits: config.rateLimits,
    ...(opts.redisRateLimitBuckets === undefined
      ? {}
      : { redisRateLimitBuckets: opts.redisRateLimitBuckets }),
    ...(opts.fanOutEvents === undefined ? {} : { fanOutEvents: opts.fanOutEvents }),
    settingsEnv: config.settingsEnv,
    maxReadyJobs: config.maxReadyJobs,
    maxHeldRuns: config.maxHeldRuns,
    priorityOffsetMs: config.priorityOffsetMs,
    bulk: config.bulk,
    ...(purgeDb === undefined ? {} : { purgeDb }),
    ...(config.holdCapMs === null || holdCapPool === null
      ? {}
      : { holdCap: { ms: config.holdCapMs, cancelDb: createDb(holdCapPool) } }),
    ...(config.retention === null ? {} : { purgeBatch: config.retention.batch }),
    instance: config.instance,
    ...(opts.eventStream === undefined ? {} : { eventStream: opts.eventStream }),
    ...(opts.compile === undefined ? {} : { compile: opts.compile }),
    ...(opts.operatorKeySpend === undefined ? {} : { operatorKeySpend: opts.operatorKeySpend }),
    ...(opts.embedder !== undefined
      ? { embedder: opts.embedder }
      : config.embeddings === null
        ? {}
        : { embedder: embedderFor(config.embeddings) }),
    ...(opts.connectionProbe === undefined ? {} : { connectionProbe: opts.connectionProbe }),
    ...(opts.mcpToolsProbe === undefined ? {} : { mcpToolsProbe: opts.mcpToolsProbe }),
    ...(opts.connectionTokenProbe === undefined
      ? {}
      : { connectionTokenProbe: opts.connectionTokenProbe }),
    ...(opts.connectionCodeExchange === undefined
      ? {}
      : { connectionCodeExchange: opts.connectionCodeExchange }),
    publicUrl: config.publicUrl,
    termsVersion: config.termsVersion,
    accessPolicy: config.accessPolicy,
    signup: { mode: config.signup.mode, captcha: opts.signupCaptcha ?? null },
    environment: config.environment,
    demo: config.demo,
    // As main.ts does, with RELAY_BYOK on (REQ-653).
    ...(config.byok === null ? {} : { byok: byokServiceFor(config.byok, catalogs) }),
    ...(opts.specImporter === undefined ? {} : { specImporter: opts.specImporter }),
    ...(opts.specFetcher === undefined ? {} : { specFetcher: opts.specFetcher }),
    ...(opts.orgSsoDns === undefined ? {} : { orgSsoDns: opts.orgSsoDns }),
    ...(opts.orgSsoProviders === undefined ? {} : { orgSsoProviders: opts.orgSsoProviders }),
    ...oidcDep(opts.oidc ?? (config.oidc === null ? undefined : createOidcProvider(config.oidc))),
    ...(opts.signInProviders === undefined ? {} : { signInProviders: opts.signInProviders }),
    ...(config.saml === null ? {} : { saml: config.saml }),
    ...(config.oidc === null
      ? {}
      : {
          oidcRequireMfa: config.oidc.mfa === 'amr',
          oidcPolicy: {
            issuer: config.oidc.issuer.href,
            ...(opts.oidcHostedDomain === undefined ? {} : { hostedDomain: opts.oidcHostedDomain }),
            ...(config.oidc.groupRoles === undefined ? {} : { groupRoles: config.oidc.groupRoles }),
          },
        }),
    ...(config.aiGateway === null ? {} : { aiGateway: createGatewayAdmin(config.aiGateway) }),
    ...(config.aiGateway === null ? {} : { routeChat: createGatewayRouteChat(config.aiGateway) }),
    ...(config.slack === null
      ? {}
      : {
          slack: {
            ...config.slack,
            respond: opts.slackRespond ?? (() => Promise.resolve()),
          },
        }),
    ...(config.billing === null
      ? {}
      : {
          billing: {
            ...config.billing,
            ...(opts.billingGateway === undefined ? {} : { stripe: opts.billingGateway }),
          },
        }),
    ...(config.emailApprovals === null ? {} : { emailApprovals: config.emailApprovals }),
    operatorUserIds: config.operatorUserIds,
    ...(config.teams === null
      ? {}
      : {
          teams: {
            appId: config.teams.appId,
            tenantId: config.teams.tenantId,
            publicUrl: config.teams.publicUrl,
            verifier: createBotFrameworkVerifier({
              appId: config.teams.appId,
              fetchJson:
                opts.teamsFetchJson ?? (() => Promise.reject(new Error('no Bot Framework here'))),
            }),
          },
        }),
    ...(config.secrets === null
      ? {}
      : {
          secretCipher: createLocalSecretCipher(
            config.secrets.current,
            config.secrets.previous,
            config.secrets.orgs,
          ),
          totpSealer: createLocalKekSealer(config.secrets.current, config.secrets.previous),
        }),
  });
  const app = buildApi(config, {
    ...wired,
    metrics,
    version: readApiVersion(),
    ...(opts.consoleDir === undefined ? {} : { consoleDir: opts.consoleDir }),
  });
  await app.ready();
  const retentionJob =
    config.retention === null || purgeDb === undefined
      ? undefined
      : wireRetentionJob({
          db,
          purgeDb,
          logger: opts.logger ?? pino({ level: 'silent' }),
          metrics,
          retention: config.retention,
        });
  const demoSweep =
    config.demo === null || purgeDb === undefined
      ? undefined
      : wireDemoSweep({
          db,
          purgeDb,
          logger: opts.logger ?? pino({ level: 'silent' }),
          metrics,
          everyMs: config.demo.sweepMs,
        });
  return {
    app,
    tdb,
    db,
    metrics,
    ...(demoSweep === undefined ? {} : { demoSweep }),
    ...(wired.scheduler === undefined ? {} : { scheduler: wired.scheduler }),
    ...(wired.bulkProcessor === undefined ? {} : { bulkProcessor: wired.bulkProcessor }),
    ...(wired.approvalExpiry === undefined ? {} : { approvalExpiry: wired.approvalExpiry }),
    ...(wired.childRuns === undefined ? {} : { childRuns: wired.childRuns }),
    ...(wired.approvalReminders === undefined
      ? {}
      : { approvalReminders: wired.approvalReminders }),
    ...(wired.spendAnomalies === undefined ? {} : { spendAnomalies: wired.spendAnomalies }),
    ...(wired.aiDrift === undefined ? {} : { aiDrift: wired.aiDrift }),
    ...(wired.insightDigests === undefined ? {} : { insightDigests: wired.insightDigests }),
    ...(wired.failureRouter === undefined ? {} : { failureRouter: wired.failureRouter }),
    ...(retentionJob === undefined ? {} : { retentionJob }),
    seed: async () => {
      await loadSeeds(createUnitOfWork(db, createRepositories), {
        catalog: catalogJson,
        seeds: seedsJson,
      });
    },
    close: async () => {
      await app.close();
      await purgePool?.end();
      await db.destroy();
      await holdCapPool?.end();
      // A borrowed database is dropped by the harness that made it.
      if (opts.database === undefined) await tdb.drop();
    },
  };
}
