// The worker's object graph (CODING_STANDARDS 1.3), shared by main.ts and the test-only drill
// entrypoints, so a drill runs the product worker and differs only in what it wraps.
import { readFileSync } from 'node:fs';
import {
  createLocalSecretCipher,
  createSsrfGuardedAgent,
  HttpSideEffectClient,
  OpenAiCompatibleProvider,
  ResendTransport,
  SmtpTransport,
} from '@relay/clients';
import { flagOn } from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createSecretReader,
  createUnitOfWork,
  ensureAuditPartitions,
  sealAuditEvents,
  createWorkerPresenceRepository,
} from '@relay/db';
import { startAuditSealer } from './runner/audit-sealer.js';
import {
  aiExecutor,
  approvalExecutor,
  conditionExecutor,
  delayExecutor,
  httpRequestExecutor,
  loadCatalogs,
  createMatchInputExecutor,
  sendEmailExecutor,
  notifyExecutor,
  orderActionExecutor,
  PRESENCE_INTERVAL_MS,
  type EngineFeature,
  type EmailTransport,
  type SideEffectClient,
} from '@relay/engine';
import type { WorkerConfig } from './config.js';
import { createLogger, type Logger } from './observability/logger.js';
import { createWorkerMetrics, type WorkerMetrics } from './observability/metrics.js';
import { traceDbQuery, tracedAiProvider } from './observability/tracing.js';
import type { ShutdownTarget } from './runner/shutdown.js';
import { createLeaseService } from './services/lease-service.js';
import { createPresenceService } from './services/presence-service.js';
import { createSecretResolver, type SecretResolver } from './services/secret-resolver.js';
import { createStepService, type ExecutorRegistry } from './services/step-service.js';
import { startWorker, workerRetryPolicy } from './worker.js';

// Same depth from src/ and dist/, so both resolve to the repo's pack (SAD 6, catalog row).
const CATALOG_URL = new URL('../../../pack/data/node_catalog.json', import.meta.url);

export interface ComposeOptions {
  /** Test drills wrap the side-effect client; the product passes nothing (SAD 13). */
  readonly wrapClient?: (client: SideEffectClient) => SideEffectClient;
}

export interface ComposedWorker {
  readonly logger: Logger;
  /** What onShutdownSignals drains and closes. */
  readonly shutdown: ShutdownTarget;
  /** main.ts serves its registry on the metrics listener. */
  readonly metrics: WorkerMetrics;
}

/** The SSRF guard's dispatcher under the flag; null keeps undici's default, as v1 and graded have it. */
export function guardedDispatcher(
  config: Pick<WorkerConfig, 'ssrf'>,
): ReturnType<typeof createSsrfGuardedAgent> | null {
  return config.ssrf.enabled ? createSsrfGuardedAgent({ allow: config.ssrf.allow }) : null;
}

/**
 * What a worker declares (REQ-223b, D-313): a feature only when its code is configured, so a
 * worker without the secrets store or the extension catalog (REQ-623) never claims a run that
 * needs it, and the api's start guard sees which workers enforce limits (REQ-234). Every worker's
 * claim honours the priority credit, so `priority_credit` is always declared (REQ-265).
 */
export function declaredFeatures(on: {
  readonly secrets: boolean;
  readonly enforceLimits: boolean;
  readonly extension: boolean;
}): EngineFeature[] {
  return [
    ...(on.secrets ? (['secret_refs'] as const) : []),
    ...(on.enforceLimits ? (['enforced_limits'] as const) : []),
    'priority_credit',
    ...(on.extension ? (['ext_nodes'] as const) : []),
  ];
}

export function composeWorker(config: WorkerConfig, opts: ComposeOptions = {}): ComposedWorker {
  const logger = createLogger(config.log);
  const pool = createPool(config.database, {
    onIdleClientError: (err) => {
      logger.warn({ err }, 'idle database client failed');
    },
  });
  const hooks = {
    onRollbackError: (err: unknown) => {
      logger.warn({ err }, 'rollback failed');
    },
    onDeadlockRetry: (err: unknown) => {
      logger.warn({ err }, 'deadlock, retrying transaction');
    },
  };
  // A db client span per statement under a claim span (REQ-274); no wrapper with tracing off.
  const db = createDb(pool, config.otel.enabled ? { observe: traceDbQuery } : {});
  const uow = createUnitOfWork(db, createRepositories, hooks);
  // REQ-223: with the store on, a step's `{"$secret": ...}` references open at step time.
  const secrets: SecretResolver | null =
    config.secrets === null
      ? null
      : createSecretResolver({
          uow: createUnitOfWork(db, (ex) => ({ secretReads: createSecretReader(ex) }), hooks),
          cipher: createLocalSecretCipher(config.secrets.current, config.secrets.previous),
        });

  const metrics = createWorkerMetrics({
    queueDepth: async () =>
      (
        await uow.transaction(async (repos) => ({
          ok: true,
          depth: await repos.jobs.depthByState(),
        }))
      ).depth,
    pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    log: logger,
  });

  // The pack catalog always; the extension one beside it only with RELAY_EXT_CATALOG (REQ-207).
  const catalogs = loadCatalogs(JSON.parse(readFileSync(CATALOG_URL, 'utf8')), {
    extension: flagOn(config.flags, 'RELAY_EXT_CATALOG'),
  });
  const catalog = catalogs.pack;
  logger.info({ extension_catalog: catalogs.extension?.nodeTypes ?? null }, 'node catalogs loaded');
  const retry = workerRetryPolicy(config);
  // REQ-268: with the guard on, every workflow-driven call goes through one checking dispatcher.
  // The AI provider keeps its own: its base URL is operator config, not something a workflow sets.
  const guard = guardedDispatcher(config);
  logger.info(
    { ssrf_guard: guard !== null, ssrf_allow: guard === null ? null : config.ssrf.allow },
    'outbound http',
  );
  const http = new HttpSideEffectClient({
    timeoutMs: config.mockWorld.timeoutMs,
    maxResponseBytes: config.mockWorld.maxResponseBytes,
    ...(guard === null ? {} : { dispatcher: guard }),
  });
  const client = opts.wrapClient ? opts.wrapClient(http) : http;
  // mock, direct and prism all speak the OpenAI chat API; only the base URL and key differ.
  // ai.complete spans; a no-op tracer when OTEL_ENABLED is off (SAD 12).
  const provider = tracedAiProvider(
    new OpenAiCompatibleProvider({
      baseUrl: config.ai.baseUrl,
      apiKey: config.ai.apiKey,
      maxResponseBytes: config.ai.maxResponseBytes,
    }),
  );
  const executors = {
    http_request: httpRequestExecutor({ client }),
    notify: notifyExecutor({ client, mockWorldUrl: config.mockWorld.baseUrl }),
    order_action: orderActionExecutor({ client, mockWorldUrl: config.mockWorld.baseUrl }),
    condition: conditionExecutor,
    // Planned only when the extension catalog is loaded (REQ-623), so harmless otherwise.
    match_input: createMatchInputExecutor(),
    // REQ-626: the transport is operator config; the client keeps its timeout and SSRF guard.
    send_email: sendEmailExecutor({
      transport: emailTransport(config, client),
      from: config.email.from,
      allowedDomains: config.email.allowedDomains,
    }),
    delay: delayExecutor,
    approval: approvalExecutor,
    ai: aiExecutor({
      provider,
      model: config.ai.model,
      maxTokens: config.ai.maxTokens,
      timeoutMs: config.ai.timeoutMs,
    }),
  } as const satisfies ExecutorRegistry;

  const steps = createStepService({
    uow,
    catalog,
    extension: catalogs.extension,
    executors,
    stepCeiling: config.engine.maxStepsCeiling,
    retry,
    metrics,
    ...(secrets === null ? {} : { secrets }),
    enforceLimits: config.enforceLimits,
  });
  const features = declaredFeatures({
    secrets: secrets !== null,
    enforceLimits: config.enforceLimits,
    extension: catalogs.extension !== null,
  });
  const leases = createLeaseService(uow, { ...config.lease, features }, { log: logger, metrics });
  // Production only, so a graded worker writes nothing new (the graded claim is unchanged: its
  // runs need no feature).
  const presence =
    config.profile === 'production'
      ? createPresenceService(
          createWorkerPresenceRepository(db),
          { owner: config.lease.owner, features, intervalMs: PRESENCE_INTERVAL_MS },
          logger,
        )
      : null;
  void presence?.start();
  const worker = startWorker(config, {
    leases,
    logger,
    retry,
    runHandler: steps.runHandler,
    metrics,
  });
  const sealer = startAuditSealer(config.runner.auditSealMs, {
    seal: () => sealAuditEvents(db),
    ensurePartitions: () => ensureAuditPartitions(db),
    log: logger.child({ component: 'audit-sealer' }),
  });
  return {
    logger,
    metrics,
    shutdown: {
      stop: async () => {
        try {
          await Promise.all([worker.stop(), sealer.stop()]);
        } finally {
          await presence?.stop();
        }
      },
      close: async () => {
        await pool.end();
        await guard?.close();
      },
    },
  };
}

/** RELAY_EMAIL_TRANSPORT as an EmailTransport (REQ-626, REQ-627); null for none. */
function emailTransport(config: WorkerConfig, client: SideEffectClient): EmailTransport | null {
  switch (config.email.transport) {
    case 'resend':
      return new ResendTransport({ client, baseUrl: config.email.resendUrl });
    case 'smtp':
      if (config.email.smtp.url === null) throw new Error('RELAY_SMTP_URL is required for smtp');
      return new SmtpTransport({
        url: config.email.smtp.url,
        requireTls: config.email.smtp.requireTls,
        timeoutMs: config.email.smtp.timeoutMs,
      });
    case 'none':
      return null;
  }
}
