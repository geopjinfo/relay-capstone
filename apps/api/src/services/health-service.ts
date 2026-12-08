import type { SystemHealth, SystemHealthCheck, HealthStatus } from '@relay/contract';
import type {
  HealthRepository,
  LastBackup,
  HealthSnapshot,
  HealthWorker,
  RetentionRepository,
  UnitOfWork,
} from '@relay/db';
import { ok, type Result } from './result.js';

export interface HealthRepos {
  readonly health: HealthRepository;
  readonly retention: Pick<RetentionRepository, 'runRetentionDays'>;
}

/** Thresholds (REQ-375, D-1262); exported so the tests and the RUNBOOK name the same numbers. */
export const HEALTH_LIMITS = {
  clockWarnMs: 1_000,
  clockFailMs: 5_000,
  /** An expired lease this old means no worker is reclaiming: workers reclaim within one poll. */
  staleLeaseSeconds: 60,
  retentionCountCap: 10_000,
  /** A backlog over this many purge batches means the purge isn't keeping up. */
  retentionBatches: 10,
  /** A daily backup with two hours' slack: older than this, a day was missed. */
  backupWarnHours: 26,
} as const;

export interface HealthService {
  check(): Promise<Result<SystemHealth>>;
}

export function createHealthService(deps: {
  readonly uow: UnitOfWork<HealthRepos>;
  /** Migration names bundled with this api, without `.sql`. */
  readonly knownMigrations: readonly string[];
  /** Null without RELAY_RETENTION; otherwise the purge batch and whether a purge login is set. */
  readonly retention: { readonly batch: number; readonly purgeConfigured: boolean } | null;
  /** A worker is live when it announced itself within this many seconds. */
  readonly freshSeconds: number;
  /** The answering process (REQ-433). `uptimeSeconds` is monotonic, so a clock step can't skew it. */
  readonly instance?: {
    readonly version: string | null;
    readonly profile: 'graded' | 'production';
    readonly secretsKek: 'env' | 'file' | 'off';
    readonly previousKeks: number;
    readonly uptimeSeconds: () => number;
    /** Where this process sends traces and errors (REQ-474); left out of the block when absent. */
    readonly telemetry?: {
      readonly tracing: boolean;
      readonly otlpPreset: 'datadog' | 'grafana' | 'honeycomb' | null;
      readonly errorReporting: boolean;
      readonly errorEnvironment: string | null;
    };
  };
  readonly now?: () => number;
}): HealthService {
  const now = deps.now ?? Date.now;
  return {
    async check() {
      const res = await deps.uow.transaction(async ({ health, retention }) => {
        const before = now();
        const snapshot = await health.snapshot(deps.freshSeconds);
        const after = now();
        const days = deps.retention === null ? null : await retention.runRetentionDays();
        const backlog =
          days === null
            ? null
            : await health.retentionBacklog(days, HEALTH_LIMITS.retentionCountCap);
        const backup = await health.lastBackup();
        return { ok: true, snapshot, midpoint: (before + after) / 2, days, backlog, backup };
      });
      const checks: SystemHealthCheck[] = [
        clockCheck(res.snapshot.dbNow.getTime() - res.midpoint),
        leasesCheck(res.snapshot),
        queueCheck(res.snapshot),
        retentionCheck(deps.retention, res.days, res.backlog),
        migrationsCheck(deps.knownMigrations, res.snapshot.migrations),
        workersCheck(res.snapshot.workers),
        backupCheck(res.backup, res.snapshot.dbNow),
      ];
      const instance = deps.instance;
      const uptime = instance === undefined ? 0 : instance.uptimeSeconds();
      return ok({
        status: worst(checks),
        checked_at: new Date(res.midpoint).toISOString(),
        checks,
        ...(instance === undefined
          ? {}
          : {
              instance: {
                version: instance.version,
                profile: instance.profile,
                started_at: new Date(res.midpoint - uptime * 1000).toISOString(),
                uptime_seconds: Math.floor(uptime),
                secrets_kek: instance.secretsKek,
                previous_keks: instance.previousKeks,
                ...(instance.telemetry === undefined
                  ? {}
                  : {
                      telemetry: {
                        tracing: instance.telemetry.tracing,
                        otlp_preset: instance.telemetry.otlpPreset,
                        error_reporting: instance.telemetry.errorReporting,
                        error_environment: instance.telemetry.errorEnvironment,
                      },
                    }),
              },
            }),
      });
    },
  };
}

const RANK: Readonly<Record<HealthStatus, number>> = { off: 0, ok: 0, warn: 1, fail: 2 };

function worst(checks: readonly SystemHealthCheck[]): SystemHealth['status'] {
  let top: SystemHealth['status'] = 'ok';
  for (const c of checks) {
    if (c.status === 'fail') return 'fail';
    if (RANK[c.status] > RANK[top]) top = 'warn';
  }
  return top;
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

export function clockCheck(skewMs: number): SystemHealthCheck {
  const abs = Math.abs(skewMs);
  const ms = Math.round(skewMs);
  // Positive means the database is ahead of the api host.
  const details = { skew_ms: ms };
  const words = `The database clock is ${String(Math.abs(ms))} ms ${ms >= 0 ? 'ahead of' : 'behind'} this api host`;
  if (abs > HEALTH_LIMITS.clockFailMs) {
    return { name: 'clock', status: 'fail', summary: `${words}; sync both with NTP`, details };
  }
  if (abs > HEALTH_LIMITS.clockWarnMs) {
    return { name: 'clock', status: 'warn', summary: `${words}; check NTP on both`, details };
  }
  return { name: 'clock', status: 'ok', summary: words, details };
}

export function leasesCheck(s: HealthSnapshot): SystemHealthCheck {
  const details = {
    leased: s.leased,
    expired: s.expired,
    oldest_expired_seconds:
      s.oldestExpiredSeconds === null ? null : Math.round(s.oldestExpiredSeconds),
    reclaimed: s.reclaimed,
  };
  const head = `${plural(s.leased, 'job')} leased, ${String(s.expired)} expired, ${String(s.reclaimed)} reclaimed and still live`;
  if (s.oldestExpiredSeconds !== null && s.oldestExpiredSeconds > HEALTH_LIMITS.staleLeaseSeconds) {
    return {
      name: 'leases',
      status: 'warn',
      summary: `${head}; the oldest expired ${String(details.oldest_expired_seconds)} s ago and no worker has reclaimed it`,
      details,
    };
  }
  return { name: 'leases', status: 'ok', summary: head, details };
}

/** A worker counts when it announced itself or holds a live lease (the snapshot lists both). */
export function queueCheck(s: HealthSnapshot): SystemHealthCheck {
  const details = { due: s.due, live_workers: s.workers.length };
  if (s.due > 0 && s.workers.length === 0) {
    return {
      name: 'queue',
      status: 'fail',
      summary: `${plural(s.due, 'job')} due and no live worker to run them`,
      details,
    };
  }
  return { name: 'queue', status: 'ok', summary: `${plural(s.due, 'job')} due now`, details };
}

export function retentionCheck(
  config: { readonly batch: number; readonly purgeConfigured: boolean } | null,
  days: number | null,
  backlog: number | null,
): SystemHealthCheck {
  if (config === null) {
    return {
      name: 'retention',
      status: 'off',
      summary: 'Run retention is off (RELAY_RETENTION)',
      details: {},
    };
  }
  if (days === null || backlog === null) {
    return {
      name: 'retention',
      status: 'off',
      summary: 'No run retention is set: every run is kept',
      details: { run_retention_days: null },
    };
  }
  const capped = backlog >= HEALTH_LIMITS.retentionCountCap;
  const details = {
    run_retention_days: days,
    backlog,
    backlog_capped: capped,
    batch: config.batch,
  };
  const count = `${capped ? 'at least ' : ''}${plural(backlog, 'finished run')} past ${plural(days, 'day')}`;
  if (!config.purgeConfigured && backlog > 0) {
    return {
      name: 'retention',
      status: 'warn',
      summary: `${count}, and this api has no purge login (DATABASE_PURGE_URL), so none will go`,
      details,
    };
  }
  if (backlog > config.batch * HEALTH_LIMITS.retentionBatches) {
    return {
      name: 'retention',
      status: 'warn',
      summary: `${count}: more than ${String(HEALTH_LIMITS.retentionBatches)} purge batches behind`,
      details,
    };
  }
  return { name: 'retention', status: 'ok', summary: `${count} waiting for the purge`, details };
}

export function migrationsCheck(
  known: readonly string[],
  applied: readonly string[],
): SystemHealthCheck {
  const appliedSet = new Set(applied);
  const knownSet = new Set(known);
  const pending = known.filter((m) => !appliedSet.has(m));
  const unknown = applied.filter((m) => !knownSet.has(m));
  const details = { applied: applied.length, pending, unknown };
  if (pending.length > 0) {
    return {
      name: 'migrations',
      status: 'fail',
      summary: `${plural(pending.length, 'migration')} not applied (${pending.join(', ')}); run pnpm db:migrate`,
      details,
    };
  }
  if (unknown.length > 0) {
    return {
      name: 'migrations',
      status: 'warn',
      summary: `The database has ${plural(unknown.length, 'migration')} this api doesn't know (${unknown.join(', ')}): this api is older than the schema`,
      details,
    };
  }
  return {
    name: 'migrations',
    status: 'ok',
    summary: `All ${plural(applied.length, 'migration')} applied`,
    details,
  };
}

const featureKey = (w: HealthWorker): string =>
  w.features === null ? '' : [...w.features].sort().join(',');

export function workersCheck(workers: readonly HealthWorker[]): SystemHealthCheck {
  const announced = workers.filter((w) => w.version !== null);
  const silent = workers.filter((w) => w.version === null);
  const versions = [...new Set(announced.map((w) => w.version ?? ''))].sort();
  const featureSets = [...new Set(announced.map(featureKey))].sort();
  const details = {
    live: workers.length,
    versions,
    feature_sets: featureSets.map((k) => (k === '' ? [] : k.split(','))),
    workers: workers.map((w) => ({ owner: w.owner, version: w.version, features: w.features })),
  };
  if (workers.length === 0) {
    return {
      name: 'workers',
      status: 'warn',
      summary: 'No live worker: nothing will run',
      details,
    };
  }
  const problems: string[] = [];
  if (versions.length > 1) problems.push(`versions differ (${versions.join(', ')})`);
  if (featureSets.length > 1) problems.push('feature sets differ');
  if (silent.length > 0) {
    problems.push(
      `${plural(silent.length, 'lease holder')} never announced itself (${silent.map((w) => w.owner).join(', ')})`,
    );
  }
  const head = plural(workers.length, 'live worker');
  if (problems.length > 0) {
    return {
      name: 'workers',
      status: 'warn',
      summary: `${head}; ${problems.join('; ')}: a rolling deploy in progress, or one stuck`,
      details,
    };
  }
  return {
    name: 'workers',
    status: 'ok',
    summary: `${head} on ${versions[0] ?? 'unknown'}`,
    details,
  };
}

/** Aged on the database clock; none recorded is `off`, since a host's own snapshots leave no row (D-1633). */
export function backupCheck(
  last: LastBackup | null | 'unavailable',
  dbNow: Date,
): SystemHealthCheck {
  if (last === 'unavailable') {
    return {
      name: 'backup',
      status: 'off',
      summary: 'Backup records need the pending migrations; run pnpm db:migrate',
      details: { last_backup: null },
    };
  }
  if (last === null) {
    return {
      name: 'backup',
      status: 'off',
      summary: 'No backup recorded; pnpm db:backup and db:pitr base record theirs',
      details: { last_backup: null },
    };
  }
  const hours = Math.max(0, (dbNow.getTime() - last.finishedAt.getTime()) / 3_600_000);
  const details = {
    kind: last.kind,
    finished_at: last.finishedAt.toISOString(),
    age_hours: Math.floor(hours),
    bytes: last.bytes,
  };
  const kind = last.kind === 'dump' ? 'dump' : 'PITR base';
  const ago = hours < 1 ? 'under an hour ago' : `${plural(Math.floor(hours), 'hour')} ago`;
  if (hours > HEALTH_LIMITS.backupWarnHours) {
    return {
      name: 'backup',
      status: 'warn',
      summary: `Last backup (a ${kind}) ${ago}; take one and check the schedule`,
      details,
    };
  }
  return { name: 'backup', status: 'ok', summary: `Last backup (a ${kind}) ${ago}`, details };
}
