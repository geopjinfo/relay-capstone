import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  closeRedis,
  createRedisEventBus,
  createRedisRateLimitBuckets,
  openRedis,
  type RedisEventBus,
} from '@relay/adapters-redis';
import {
  createDb,
  createTenantLookupRepository,
  createIntakeHoldRepository,
  createPool,
  createRunEventRepository,
  createUnitOfWork,
  createKnowledgeBaseRepository,
  createWorkerPresenceRepository,
  DEFAULT_SCOPE,
  pendingApprovalCount,
  roleBypassesRls,
  type RunEvent,
  weakDatabaseCredential,
} from '@relay/db';
import type { EventBus } from '@relay/platform';
import { flagOn } from '@relay/contract';
import { intakeHoldRefusal } from './lib/intake-hold-check.js';
import { githubClient, googleClient } from './adapters/sign-in-clients.js';
import { loadCatalogs } from '@relay/engine';
import { buildApi } from './app.js';
import { runEventCodec } from './adapters/run-event-codec.js';
import { bindCompiler } from './services/compile-binding.js';
import { operatorKeySpendFor } from './services/operator-ai-key.js';
import { apiKeyEnvFor } from './lib/api-key.js';
import { catalogFilesFor, omittedNodeTypes } from './lib/catalog-files.js';
import { loadTemplates } from './lib/template-store.js';
import { CONSOLE_DIST } from './console.js';
import { compilerProviderFor, recordedLabelOf } from './compiler-provider.js';
import { byokServiceFor } from './byok-provider.js';
import {
  ConfigError,
  demoSweepProblem,
  loadApiConfigFromProcess,
  purgeDatabaseOf,
  type ApiConfig,
} from './config.js';
import { createGatewayRouteChat } from './adapters/gateway-chat-client.js';
import { createGatewayAdmin } from './adapters/gateway-admin-client.js';
import { createOidcProvider } from './lib/oidc-client.js';
import {
  createErrorReporter,
  createLocalKekSealer,
  createLocalSecretCipher,
  createTurnstileVerifier,
  embedderFor,
} from '@relay/clients';
import { DEFAULT_TENANT, runAsTenant, setTenancyMode } from './tenancy/request-tenant.js';
import { loopWorkspaces, perWorkspaceLoops, type LoopSpec } from './tenancy/background-loops.js';
import { perWorkspace } from './tenancy/per-workspace.js';
import {
  deferOrgCheck,
  isConnectionError,
  type OrgCheckOutcome,
  singleModeOrgsRefusal,
} from './tenancy/single-mode-orgs.js';
import { createLogger } from './observability/logger.js';
import { createApiMetrics } from './observability/metrics.js';
import { startMetricsServer } from './observability/metrics-server.js';
import { startTracing, traceDbQuery } from './observability/tracing.js';
import type { DrainState } from './services/readiness-service.js';
import { createChangeFeedRelay } from './services/change-feed-service.js';
import { createWebhookDeriver } from './services/webhook-deriver.js';
import { createShutdown } from './shutdown.js';
import { abortOutbound, shutdownSignal } from './shutdown-signal.js';
import { readApiVersion } from './version.js';
import { describeRefusals, featureRefusals } from './services/feature-guard-service.js';
import { SCHEDULER_POLL_MS, startScheduler } from './services/schedule-service.js';
import {
  changeFeedRepositories,
  secretBindingsEnabled,
  wireApi,
  wireDemoSweep,
  wireLimitsSweeper,
  wireRetentionJob,
  wireUsageRollupJob,
} from './wiring.js';

// Same depth from src/ and dist/, so dev and the built image both find the pack.
const CATALOG_URL = new URL('../../../pack/data/node_catalog.json', import.meta.url);
const TEMPLATES_URL = new URL('../../../templates/', import.meta.url);

// Composition root (CODING_STANDARDS §10): config -> data sources -> services -> routes.
function configOrExit(): ApiConfig {
  try {
    return loadApiConfigFromProcess();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    // Before the logger exists, so plain stderr; the message names variables, never values.
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

const config = configOrExit();
// Off unless SENTRY_DSN is set; error lines with an `err` also go there (REQ-474, D-1772).
const errors =
  config.errors === null ? null : createErrorReporter({ ...config.errors, service: 'relay-api' });
const logger = createLogger(config.log, undefined, errors);

const tracing = startTracing({ ...config.otel, serviceName: 'relay-api' });
// The pack catalog always; the extension one beside it only with RELAY_EXT_CATALOG (REQ-207).
const packCatalog: unknown = JSON.parse(readFileSync(CATALOG_URL, 'utf8'));
// Types no worker runs under these flags stay out of publish and GET /catalog (REQ-494, REQ-487).
const omitNodeTypes = omittedNodeTypes(config.flags);
const catalogs = loadCatalogs(packCatalog, {
  extension: flagOn(config.flags, 'RELAY_EXT_CATALOG'),
  omitNodeTypes,
});
const catalog = catalogs.pack;
logger.info({ extension_catalog: catalogs.extension?.nodeTypes ?? null }, 'node catalogs loaded');
// Built before the pool, so a recordings file that can't be read or written is reported as the
// config error it is, even with no database (REQ-551).
const compiler = compilerOrExit();
function compilerOrExit(): ReturnType<typeof bindCompiler> {
  try {
    return bindCompiler(
      config.compilerAi,
      catalogs,
      (ai) => compilerProviderFor(ai, logger),
      recordedLabelOf,
    );
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
// A default database login on a real deploy is one guess away (REQ-276); warn, don't refuse.
const weakLogin =
  config.profile === 'production' ? weakDatabaseCredential(config.database.connectionString) : null;
if (weakLogin !== null) {
  logger.warn({ reason: weakLogin }, 'DATABASE_URL uses a default or weak login; set your own');
}
// Local login without a secrets KEK stores TOTP secrets raw (REQ-276, D-409).
if (
  config.profile === 'production' &&
  flagOn(config.flags, 'RELAY_LOCAL_LOGIN') &&
  config.secrets === null
) {
  logger.warn(
    'local login stores TOTP secrets unsealed; turn on RELAY_SECRETS with RELAY_SECRETS_KEK, then run secrets-rewrap',
  );
}
const pool = createPool(config.database, {
  onIdleClientError: (err) => {
    logger.warn({ err }, 'idle database client lost');
  },
});
// A db client span per statement under a traced request (REQ-274); no wrapper with tracing off.
const dbOptions = config.otel.enabled ? { observe: traceDbQuery } : {};
const db = createDb(pool, dbOptions);
// Rolling-deploy guard, step two (REQ-223b, D-313): a flag whose runs need an engine feature
// stays off while a live worker can't run it, so the api refuses to start with it on.
const refusals = await featureRefusals(config.flags, createWorkerPresenceRepository(db)).catch(
  async (err: unknown) => {
    // 42883: relay_workers_lacking() doesn't exist, so migration 0019 hasn't run yet.
    const missing =
      typeof err === 'object' && err !== null && 'code' in err && err.code === '42883';
    logger.error(
      { err },
      missing
        ? 'feature check needs migration 0019_engine_features: run migrations first'
        : 'feature check could not reach the database',
    );
    await pool.end();
    await errors?.flush(2_000);
    process.exit(1);
  },
);
if (refusals.length > 0) {
  logger.error(
    {
      refusals: refusals.map((r) => ({
        flag: r.flag,
        feature: r.feature,
        workers: r.workers.map((w) => w.owner),
      })),
    },
    describeRefusals(refusals),
  );
  await pool.end();
  process.exit(1);
}
// A multi-tenant api leans on the workspace policies as its second wall (REQ-701, ADR-0012).
if (config.tenancy === 'multi' && (await roleBypassesRls(db))) {
  logger.error(
    'RELAY_TENANCY=multi needs a database role held by row-level security: connect the api as a member of relay_api, not a superuser, BYPASSRLS role or table owner',
  );
  await pool.end();
  process.exit(1);
}
// Single mode serves org_default alone, so a second org means the install has gone multi (REQ-783).
const checkOrgs = () => singleModeOrgsRefusal(config.tenancy, createTenantLookupRepository(db));
const stopOnOrgCheck = async (outcome: OrgCheckOutcome): Promise<void> => {
  if ('refusal' in outcome) {
    if (outcome.refusal === null) return;
    logger.error(outcome.refusal);
  } else {
    // 42883: relay_org_count() doesn't exist yet; 42501: this login may not run it.
    const { err } = outcome;
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    logger.error(
      { err },
      code === '42883'
        ? 'org check needs relay_org_count(): run migrations first'
        : code === '42501'
          ? 'org check was denied relay_org_count(): a permission problem, connect the api as a member of relay_api'
          : 'org check failed',
    );
  }
  await pool.end();
  await errors?.flush(2_000);
  process.exit(1);
};
const firstOrgCheck = await checkOrgs().then(
  (refusal): OrgCheckOutcome => ({ refusal }),
  (err: unknown): OrgCheckOutcome => ({ err }),
);
if ('err' in firstOrgCheck && isConnectionError(firstOrgCheck.err)) {
  logger.warn(
    { err: firstOrgCheck.err },
    'org check could not reach the database; it runs again every 5 s until the database answers',
  );
  deferOrgCheck(checkOrgs, (outcome) => void stopOnOrgCheck(outcome));
} else {
  await stopOnOrgCheck(firstOrgCheck);
}
// Knowledge bases (REQ-475) need migration 0105's tables, which it skips without pgvector.
if (
  config.embeddings !== null &&
  !(await createKnowledgeBaseRepository(db, DEFAULT_SCOPE).available())
) {
  logger.error(
    'RELAY_KNOWLEDGE_BASE is on but the knowledge base tables are missing: run Postgres with pgvector and migrate (RUNBOOK, Knowledge bases)',
  );
  await pool.end();
  process.exit(1);
}
const holdRefusal = await intakeHoldRefusal(
  config.profile,
  config.flags,
  createIntakeHoldRepository(db),
).catch(async (err: unknown) => {
  logger.error({ err }, 'intake hold check could not reach the database');
  await pool.end();
  process.exit(1);
});
if (holdRefusal !== null) {
  logger.error(holdRefusal);
  await pool.end();
  process.exit(1);
}
const state: DrainState = { draining: false };
const metrics = createApiMetrics({
  pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
  approvalsPending: () => pendingApprovalCount(db),
  log: logger,
});
const purgeDatabase = purgeDatabaseOf(config);
if (config.retention !== null && purgeDatabase === null) {
  // Not fatal: retention is on by default under production, and with no retention set nothing
  // needs purging. PUT /settings/retention refuses a number until a purge login is set.
  logger.error(
    'run retention is on but DATABASE_PURGE_URL is not set: nothing will be purged (RUNBOOK, Run retention)',
  );
}
const purgePool =
  purgeDatabase === null
    ? null
    : createPool(purgeDatabase, {
        onIdleClientError: (err) => {
          logger.warn({ err }, 'idle purge client lost');
        },
      });
const purgeDb = purgePool === null ? null : createDb(purgePool, dbOptions);
// REQ-746: the hold cap cancels from a connection of its own, never one the holders have taken.
const holdCapPool =
  config.holdCapMs === null
    ? null
    : createPool(
        { ...config.database, max: 1, applicationName: 'relay-api-hold-cap' },
        {
          onIdleClientError: (err) => {
            logger.warn({ err }, 'idle hold cap client lost');
          },
        },
      );
// REQ-587: rate limit buckets and the run feed's fan-out on Redis, with Postgres as the fallback
// while it doesn't answer. With neither feature on, nothing connects.
const eventStreamOn = config.profile === 'production' && flagOn(config.flags, 'RELAY_EVENT_STREAM');
const openRedisFor = (url: string, name: string) =>
  openRedis({
    url,
    name,
    onError: (err) => {
      logger.warn({ err, client: name }, 'Redis connection error; Postgres serves meanwhile');
    },
  });
const redis =
  config.redis === null || (config.rateLimits === null && !eventStreamOn)
    ? null
    : openRedisFor(config.redis.url, 'relay-api');
const redisFeed =
  config.redis === null || !eventStreamOn ? null : openRedisFor(config.redis.url, 'relay-api-feed');
// Set when the wiring builds the event stream, which happens only with RELAY_EVENT_STREAM on.
const fanOut: { bus: RedisEventBus<RunEvent> | null } = { bus: null };
// Before anything opens a unit of work: multi refuses work that names no tenant (REQ-710).
setTenancyMode(config.tenancy);
const operatorKeySpend = operatorKeySpendFor(config);
const wired = wireApi({
  db,
  ...(config.embeddings === null ? {} : { embedder: embedderFor(config.embeddings) }),
  catalog,
  extension: catalogs.extension,
  stepCeiling: config.stepCeiling,
  retryRule: config.retry,
  logger,
  state,
  metrics,
  flags: { profile: config.profile, flags: [...config.flags] },
  apiKeyEnv: apiKeyEnvFor(config.nodeEnv),
  sessionLifetimes: {
    idleSeconds: config.auth.sessionIdleSeconds,
    absoluteSeconds: config.auth.sessionAbsoluteSeconds,
  },
  loginThrottle: config.auth.loginThrottle,
  demoAccountEmail: config.demoAccountEmail,
  rateLimits: config.rateLimits,
  ...(redis === null || config.rateLimits === null
    ? {}
    : { redisRateLimitBuckets: createRedisRateLimitBuckets(redis) }),
  ...(redis === null || redisFeed === null
    ? {}
    : {
        fanOutEvents: (postgres: EventBus<RunEvent>) => {
          fanOut.bus = createRedisEventBus({
            source: postgres,
            publisher: redis,
            subscriber: redisFeed,
            codec: runEventCodec,
            instanceId: `${hostname()}:${String(process.pid)}:${randomUUID().slice(0, 8)}`,
            pollMs: config.changeFeed.pollMs,
            log: logger,
            onFallback: () => {
              metrics.adapterFallback('event_bus');
            },
          });
          return fanOut.bus;
        },
      }),
  settingsEnv: config.settingsEnv,
  maxReadyJobs: config.maxReadyJobs,
  maxHeldRuns: config.maxHeldRuns,
  priorityOffsetMs: config.priorityOffsetMs,
  bulk: config.bulk,
  ...(purgeDb === null ? {} : { purgeDb }),
  ...(config.holdCapMs === null || holdCapPool === null
    ? {}
    : { holdCap: { ms: config.holdCapMs, cancelDb: createDb(holdCapPool) } }),
  ...(config.retention === null ? {} : { purgeBatch: config.retention.batch }),
  instance: { ...config.instance, telemetry: config.telemetry },
  errors,
  signInProviders: [
    ...(config.signInProviders.google === null
      ? []
      : [googleClient(config.signInProviders.google)]),
    ...(config.signInProviders.github === null
      ? []
      : [githubClient(config.signInProviders.github)]),
  ],
  ...(config.saml === null ? {} : { saml: config.saml }),
  ...(config.oidc === null
    ? {}
    : {
        oidc: createOidcProvider(config.oidc),
        oidcRequireMfa: config.oidc.mfa === 'amr',
        oidcPolicy: {
          issuer: config.oidc.issuer.href,
          ...(config.oidc.hostedDomain === undefined
            ? {}
            : { hostedDomain: config.oidc.hostedDomain }),
          ...(config.oidc.groupRoles === undefined ? {} : { groupRoles: config.oidc.groupRoles }),
        },
      }),
  ...(config.aiGateway === null ? {} : { aiGateway: createGatewayAdmin(config.aiGateway) }),
  ...(config.aiGateway === null ? {} : { routeChat: createGatewayRouteChat(config.aiGateway) }),
  ...(config.slack === null ? {} : { slack: config.slack }),
  ...(config.billing === null ? {} : { billing: config.billing }),
  ...(config.emailApprovals === null ? {} : { emailApprovals: config.emailApprovals }),
  operatorUserIds: config.operatorUserIds,
  demo: config.demo,
  ...(config.teams === null
    ? {}
    : {
        teams: {
          appId: config.teams.appId,
          tenantId: config.teams.tenantId,
          publicUrl: config.teams.publicUrl,
        },
      }),
  publicUrl: config.publicUrl,
  termsVersion: config.termsVersion,
  accessPolicy: config.accessPolicy,
  signup: {
    mode: config.signup.mode,
    captcha:
      config.signup.turnstile === null
        ? null
        : {
            siteKey: config.signup.turnstile.siteKey,
            verify: createTurnstileVerifier({
              secret: config.signup.turnstile.secret,
              timeoutMs: 5_000,
              signal: shutdownSignal,
            }),
            failOpen: config.signup.turnstile.failOpen,
          },
  },
  environment: config.environment,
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
  catalogFiles: catalogFilesFor(packCatalog, catalogs.extension !== null, omitNodeTypes),
  // Read once at startup: a broken manifest stops the api instead of serving a bad template.
  ...(config.profile === 'production' && flagOn(config.flags, 'RELAY_TEMPLATES')
    ? { templates: loadTemplates(TEMPLATES_URL) }
    : {}),
  eventStream: { pollMs: config.changeFeed.pollMs, maxStreams: config.changeFeed.maxStreams },
  ...compiler,
  // REQ-754: multi mode's own model calls on the operator's keys go through the org plan's grant.
  ...(operatorKeySpend === null ? {} : { operatorKeySpend }),
  ...(config.byok === null ? {} : { byok: byokServiceFor(config.byok, catalogs) }),
});
const app = buildApi(config, {
  ...wired,
  metrics,
  version: readApiVersion(),
  consoleDir: fileURLToPath(CONSOLE_DIST),
});
// The change feed relay (REQ-235, D-335). Its consumers are the webhook deriver (REQ-237,
// D-339), with RELAY_WEBHOOKS on, and the failure router (REQ-238, D-511), with
// RELAY_FAILURE_ROUTING on; without either the relay only runs retention. Retention runs in both
// profiles, since the trigger writes run_events in both.
const feedRepositories = changeFeedRepositories({
  secrets: flagOn(config.flags, 'RELAY_SECRETS'),
  connections: flagOn(config.flags, 'RELAY_CONNECTIONS'),
  secretBindings: secretBindingsEnabled(config.profile, config.flags),
});
const webhookDeriver = flagOn(config.flags, 'RELAY_WEBHOOKS') ? createWebhookDeriver() : undefined;
const changeFeed = createChangeFeedRelay<ReturnType<typeof feedRepositories>>({
  uow: createUnitOfWork(db, feedRepositories, {
    onRollbackError: (err) => {
      logger.warn({ err }, 'change feed rollback failed');
    },
  }),
  events: createRunEventRepository(db),
  consumers: [
    ...(webhookDeriver === undefined ? [] : [webhookDeriver]),
    ...(wired.failureRouter === undefined ? [] : [wired.failureRouter]),
  ],
  pollMs: config.changeFeed.pollMs,
  batchSize: 500,
  retention: {
    olderThanSeconds: config.changeFeed.retentionSeconds,
    everyMs: 60_000,
    batch: 5_000,
  },
  log: logger,
  onPass: (consumer, count, lag) => {
    metrics.changeFeedPass(consumer, count, lag);
  },
});
// Seed a missing cursor before accepting work. The relay validates stored cursors when it polls.
if (webhookDeriver !== undefined) {
  await changeFeed.initializeCursor(webhookDeriver.name);
}
if (wired.failureRouter !== undefined) {
  await changeFeed.initializeCursor(wired.failureRouter.name);
}
// The limits sweeper (REQ-234, D-381): production with RELAY_ENFORCE_LIMITS on only, so graded
// never runs it. It cancels through the same service as POST /runs/{id}/cancel.
const limitsSweeper =
  config.limits === null
    ? null
    : wireLimitsSweeper({
        db,
        logger,
        metrics,
        limits: config.limits,
        intakeHold: config.maxHeldRuns !== null,
      });
// Run retention (REQ-267, D-328): production with RELAY_RETENTION on only. It deletes through its
// own small pool as the purge role (REQ-218); the api's pool never holds that privilege.
const retentionJob =
  config.retention === null || purgeDb === null
    ? null
    : wireRetentionJob({
        db,
        purgeDb,
        logger,
        metrics,
        retention: config.retention,
      });
// Usage metering (REQ-751, D-2072): RELAY_USAGE_METERING on only. Replicas may overlap; the
// rollup's upsert keeps the larger count, so a second pass changes nothing.
const usageRollup =
  config.usageMetering === null
    ? null
    : wireUsageRollupJob({
        db,
        logger,
        everyMs: config.usageMetering.everyMs,
        ...(config.usageMetering.meters === null ? {} : { meters: config.usageMetering.meters }),
      });
// Plan run limits (REQ-752, D-2183) read the rollup's counters for closed days; without it each
// check counts the org's whole month live, which is exact but grows with the month's runs.
if (config.tenancy === 'multi' && config.usageMetering === null) {
  logger.warn('RELAY_USAGE_METERING is off: plan runs per month are counted live over the month');
}
// The hosted trial's sweep (REQ-486 part three): it erases through the purge login, so a trial
// without one would keep every visitor's runs; say so loudly rather than fail the start.
const demoProblem = demoSweepProblem(config);
if (demoProblem !== null) logger.error(demoProblem);
const demoSweep =
  config.demo === null || purgeDb === null
    ? null
    : wireDemoSweep({ db, purgeDb, logger, metrics, everyMs: config.demo.sweepMs });
// Its own listener, before the api's, so a port clash fails the start (SAD 11).
const metricsServer = await startMetricsServer(metrics.registry, config.metrics, logger);

// Set once the api listens; shutdown stops it if it started.
const running: {
  scheduler?: { stop(): Promise<void> };
  perWorkspace?: readonly { stop(): Promise<void> }[];
} = {};
const shutdown = createShutdown({
  state,
  drainMs: config.http.drainMs,
  logger,
  closeServer: () => app.close(),
  cancelOutbound: abortOutbound,
  // Tracing last, so the drain's spans are flushed.
  closeResources: [
    // Before the pool goes: a fire in flight commits or rolls back first.
    () => running.scheduler?.stop() ?? Promise.resolve(),
    async () => {
      await Promise.all((running.perWorkspace ?? []).map((l) => l.stop()));
    },
    // Before the pool, so a batch in flight commits or rolls back on a live connection.
    () => changeFeed.stop(),
    async () => {
      await limitsSweeper?.stop();
    },
    // A bulk item in flight commits or rolls back on a live connection; the rest wait for a restart.
    async () => {
      await wired.bulkProcessor?.stop();
      // Before the pool: an expiry in flight commits or rolls back on a live connection.
      await wired.approvalExpiry?.stop();
      await wired.approvalReminders?.stop();
      await wired.childRuns?.stop();
      await wired.spendAnomalies?.stop();
      await wired.aiDrift?.stop();
      await wired.insightDigests?.stop();
    },
    // A purge batch in flight commits or rolls back before its pool goes.
    async () => {
      await retentionJob?.stop();
      await usageRollup?.stop();
      await demoSweep?.stop();
      await purgePool?.end();
    },
    // After the server, so no stream reads it; it hands its lease back before the clients go.
    async () => {
      await fanOut.bus?.stop();
      if (redis !== null) closeRedis(redis);
      if (redisFeed !== null) closeRedis(redisFeed);
    },
    async () => {
      await db.destroy();
      await holdCapPool?.end();
    },
    () => metricsServer.close(),
    // Bounded and never rejects: a collector that is down costs a warning, not exit 1.
    // Side by side, so traces and error reports share one 2 s of the drain budget.
    async () => {
      const [outcome, errorsFlushed] = await Promise.all([
        tracing.shutdown(),
        errors === null ? Promise.resolve(true) : errors.flush(2_000),
      ]);
      if (outcome !== 'flushed') logger.warn({ outcome }, 'trace flush incomplete');
      if (!errorsFlushed) logger.warn('error report flush incomplete');
    },
  ],
  exit: (code) => process.exit(code),
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

await app.listen({ host: config.http.host, port: config.http.port });
// Background loops act in the install's default workspace until REQ-715 runs them per
// workspace; timers started here keep this context (D-2007).
await runAsTenant(DEFAULT_TENANT, async () => {
  changeFeed.start();
  fanOut.bus?.start();
  if (config.tenancy === 'multi') {
    // Each loop visits every workspace in turn as its tenant (REQ-715, D-2012).
    const workspaces = createTenantLookupRepository(db);
    const visit = (l: LoopSpec) =>
      perWorkspace({
        ...l,
        workspaces: loopWorkspaces(l, workspaces),
        log: logger,
      });
    if (wired.scheduler !== undefined) {
      const { scheduler } = wired;
      await visit({
        name: 'schedule_reconcile',
        everyMs: 1,
        run: () => scheduler.reconcile(logger),
      }).pass();
    }
    const loops = perWorkspaceLoops(wired, {
      limitsSweeper,
      retentionJob,
      limitsEveryMs: config.limits?.sweepMs ?? null,
      retentionEveryMs: config.retention?.everyMs ?? null,
      log: logger,
    }).map(visit);
    for (const loop of loops) loop.start();
    running.perWorkspace = loops;
  } else {
    // Schedules (REQ-233): every replica polls, with no leader; SKIP LOCKED keeps them apart.
    if (wired.scheduler !== undefined) {
      // Rows for workflows published before 0023 or while the flag was off; stale rows go.
      await wired.scheduler.reconcile(logger);
      running.scheduler = startScheduler(wired.scheduler, {
        pollMs: SCHEDULER_POLL_MS,
        log: logger,
      });
    }
    limitsSweeper?.start();
    // Bulk actions (REQ-232): every replica works them; SKIP LOCKED keeps items apart.
    wired.bulkProcessor?.start();
    // Approval expiry (REQ-287 part three): production with RELAY_APPROVAL_POLICIES only.
    wired.approvalExpiry?.start();
    // Approval reminders (REQ-488 part two): with RELAY_APPROVAL_POLICIES and RELAY_WEBHOOKS.
    wired.approvalReminders?.start();
    // Sub-workflows (REQ-285): every replica may route; the unique child key keeps one child a step.
    wired.childRuns?.start();
    wired.spendAnomalies?.start();
    wired.aiDrift?.start();
    wired.insightDigests?.start();
    // Run retention (REQ-267): every replica may pass; SKIP LOCKED keeps their batches apart.
    retentionJob?.start();
    // The trial sweep (REQ-486): every replica may pass; the cancel and purge locks keep them apart.
    demoSweep?.start();
  }
  // Usage metering rolls up every org in one pass (REQ-751), so it runs once in either mode.
  usageRollup?.start();
});
