import { createStripeClient } from '@relay/clients';
import {
  createAuditRepository,
  createDemoRepository,
  createMeterReportRepository,
  createOrgPlanRepository,
  createPurgeRepository,
  createRepositories,
  createUnitOfWork,
  createUsageRepository,
  DEFAULT_SCOPE,
  type Database,
  type StripeUsageMeter,
} from '@relay/db';
import type { Kysely } from 'kysely';
import type { Logger } from '../observability/logger.js';
import type { ApiMetrics } from '../observability/metrics.js';
import { shutdownSignal } from '../shutdown-signal.js';
import { currentScope, currentWorkspaceId } from '../tenancy/request-tenant.js';
import { createCancelService } from '../services/cancel-service.js';
import { createDemoSweep, type DemoSweep } from '../services/demo-sweep-service.js';
import { createLimitsSweeper, type LimitsSweeper } from '../services/limits-sweeper-service.js';
import { createMeterReporter } from '../services/meter-report-service.js';
import { createRetentionJob, type RetentionJob } from '../services/retention-service.js';
import { createUsageRollupJob, type UsageRollupJob } from '../services/usage-rollup-service.js';
import { apiHooks, metricsDep, STRIPE_TIMEOUT_MS } from './unit-of-work.js';

/**
 * The limits sweeper (REQ-234, D-381), over the same scoped unit of work and cancel service as
 * POST /runs/{id}/cancel. main.ts starts it only when `config.limits` is set.
 */
export function wireLimitsSweeper(w: {
  readonly db: Kysely<Database>;
  readonly logger: Logger;
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  readonly limits: { readonly queueTtlSeconds: number; readonly sweepMs: number };
  /** RELAY_INTAKE_HOLD on (REQ-385): the queue TTL skips held runs. */
  readonly intakeHold?: boolean;
}): LimitsSweeper {
  const uow = createUnitOfWork(
    w.db,
    (ex) => createRepositories(ex, currentScope()),
    apiHooks(w.logger),
  );
  return createLimitsSweeper({
    uow,
    cancel: createCancelService({ uow, ...metricsDep(w.metrics) }),
    queueTtlSeconds: w.limits.queueTtlSeconds,
    ...(w.intakeHold === true ? { intakeHold: true } : {}),
    everyMs: w.limits.sweepMs,
    batch: 100,
    log: w.logger,
  });
}

/**
 * The daily usage rollup (REQ-751, D-2072): unscoped, since an org's counters span its
 * workspaces; the database functions it calls run as owner. main.ts starts it only when
 * `config.usageMetering` is set.
 */
export function wireUsageRollupJob(w: {
  readonly db: Kysely<Database>;
  readonly logger: Logger;
  readonly everyMs: number;
  /** Stripe metering (REQ-772): the key and each meter's Stripe event name. */
  readonly meters?: {
    readonly secretKey: string;
    readonly events: Readonly<Partial<Record<StripeUsageMeter, string>>>;
  };
}): UsageRollupJob {
  return createUsageRollupJob({
    usage: createUsageRepository(w.db),
    everyMs: w.everyMs,
    log: w.logger,
    ...(w.meters === undefined
      ? {}
      : {
          reporter: createMeterReporter({
            reports: createMeterReportRepository(w.db),
            gateway: createStripeClient({
              secretKey: w.meters.secretKey,
              timeoutMs: STRIPE_TIMEOUT_MS,
              signal: shutdownSignal,
            }),
            events: w.meters.events,
            log: w.logger,
          }),
        }),
  });
}

/**
 * The retention job (REQ-267, D-328): reads the setting and audits through the api's own scoped
 * unit of work, and deletes through the purge role's pool. main.ts starts it only when
 * `config.retention` is set, which needs the production profile and RELAY_RETENTION on.
 */
export function wireRetentionJob(w: {
  readonly db: Kysely<Database>;
  readonly purgeDb: Kysely<Database>;
  readonly logger: Logger;
  readonly metrics?: Pick<ApiMetrics, 'runsPurged'>;
  readonly retention: { readonly batch: number; readonly everyMs: number };
}): RetentionJob {
  // The purge repository scopes its own batches because the purge role crosses workspaces.
  const purgeUow = createUnitOfWork(w.purgeDb, (ex) => ({
    purge: createPurgeRepository(ex, currentScope()),
  }));
  return createRetentionJob({
    apiUow: createUnitOfWork(
      w.db,
      (ex) => ({
        ...createRepositories(ex, currentScope()),
        plans: createOrgPlanRepository(ex, currentScope()),
      }),
      apiHooks(w.logger),
    ),
    purgeUow,
    purgePrismBatch: async (days, limit) => {
      const result = await purgeUow.transaction(async ({ purge }) => ({
        ok: true,
        full: await purge.purgePrismBatch(days, limit),
      }));
      return result.full;
    },
    workspaceId: currentWorkspaceId,
    batch: w.retention.batch,
    everyMs: w.retention.everyMs,
    log: w.logger,
    ...(w.metrics === undefined ? {} : { metrics: w.metrics }),
  });
}

/**
 * The hosted trial's sweep (REQ-486 part three, D-1457): reads the trial's tables and audits
 * through the api's scoped unit of work, cancels through the run cancel path, and erases through
 * the purge role's pool. main.ts starts it only with the trial on and a purge login set.
 */
export function wireDemoSweep(w: {
  readonly db: Kysely<Database>;
  readonly purgeDb: Kysely<Database>;
  readonly logger: Logger;
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  readonly everyMs: number;
}): DemoSweep {
  const uow = createUnitOfWork(
    w.db,
    (ex) => createRepositories(ex, currentScope()),
    apiHooks(w.logger),
  );
  return createDemoSweep({
    apiUow: createUnitOfWork(
      w.db,
      (ex) => ({
        demo: createDemoRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      apiHooks(w.logger),
    ),
    purgeUow: createUnitOfWork(w.purgeDb, (ex) => ({
      purge: createPurgeRepository(ex, currentScope()),
    })),
    cancel: createCancelService({ uow, ...metricsDep(w.metrics) }),
    workspaceId: DEFAULT_SCOPE.workspaceId,
    batch: 100,
    everyMs: w.everyMs,
    log: w.logger,
  });
}
