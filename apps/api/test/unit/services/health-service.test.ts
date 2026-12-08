import { describe, expect, it } from 'vitest';
import type { HealthSnapshot, LastBackup } from '@relay/db';
import {
  backupCheck,
  clockCheck,
  createHealthService,
  HEALTH_LIMITS,
  leasesCheck,
  migrationsCheck,
  queueCheck,
  retentionCheck,
  workersCheck,
  type HealthRepos,
} from '../../../src/services/health-service.js';

const T0 = Date.parse('2026-12-05T12:00:00Z');

function snapshot(over: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    dbNow: new Date(T0),
    leased: 0,
    expired: 0,
    oldestExpiredSeconds: null,
    reclaimed: 0,
    due: 0,
    workers: [{ owner: 'w1', version: 'relay-worker/2', features: ['secret_refs'] }],
    migrations: ['0001_init', '0002_next'],
    ...over,
  };
}

function service(opts: {
  snap?: HealthSnapshot;
  days?: number | null;
  backlog?: number;
  retention?: { batch: number; purgeConfigured: boolean } | null;
  times?: number[];
  backup?: LastBackup | null | 'unavailable';
}) {
  const calls: string[] = [];
  const times = [...(opts.times ?? [T0, T0])];
  const repos: HealthRepos = {
    health: {
      snapshot: (fresh) => {
        calls.push(`snapshot ${String(fresh)}`);
        return Promise.resolve(opts.snap ?? snapshot());
      },
      retentionBacklog: (days, cap) => {
        calls.push(`backlog ${String(days)} ${String(cap)}`);
        return Promise.resolve(opts.backlog ?? 0);
      },
      lastBackup: () => Promise.resolve(opts.backup ?? null),
    },
    retention: { runRetentionDays: () => Promise.resolve(opts.days ?? null) },
  };
  const svc = createHealthService({
    uow: { transaction: (fn) => fn(repos) },
    knownMigrations: ['0001_init', '0002_next'],
    retention: opts.retention === undefined ? null : opts.retention,
    freshSeconds: 60,
    now: () => times.shift() ?? T0,
  });
  return { svc, calls };
}

describe('System health (REQ-375)', () => {
  it('REQ-375: a healthy deployment is ok, with every check in order and retention off', async () => {
    const { svc, calls } = service({});
    const res = await svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value.status).toBe('ok');
    expect(res.value.checked_at).toBe('2026-12-05T12:00:00.000Z');
    expect(res.value.checks.map((c) => [c.name, c.status])).toEqual([
      ['clock', 'ok'],
      ['leases', 'ok'],
      ['queue', 'ok'],
      ['retention', 'off'],
      ['migrations', 'ok'],
      ['workers', 'ok'],
      ['backup', 'off'],
    ]);
    // Retention off: its setting is never read.
    expect(calls).toEqual(['snapshot 60']);
  });

  it('REQ-375: clock skew is measured against the midpoint of the snapshot call', async () => {
    // The call took 4 s; the database read T0 + 2.5 s, so it is 0.5 s ahead of the midpoint.
    const { svc } = service({
      snap: snapshot({ dbNow: new Date(T0 + 2_500) }),
      times: [T0, T0 + 4_000],
    });
    const res = await svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value.checks[0]).toMatchObject({
      name: 'clock',
      status: 'ok',
      details: { skew_ms: 500 },
    });
  });

  it('REQ-375: clock skew within 1 s is ok, within 5 s warn, beyond fail, either way', () => {
    expect(clockCheck(HEALTH_LIMITS.clockWarnMs).status).toBe('ok');
    expect(clockCheck(-1_001).status).toBe('warn');
    expect(clockCheck(HEALTH_LIMITS.clockFailMs).status).toBe('warn');
    expect(clockCheck(5_001).status).toBe('fail');
    expect(clockCheck(-7_000).summary).toContain('7000 ms behind');
  });

  it('REQ-375: a lease expired for more than 60 s warns that no worker is reclaiming', () => {
    expect(leasesCheck(snapshot({ expired: 1, oldestExpiredSeconds: 59 })).status).toBe('ok');
    const stale = leasesCheck(
      snapshot({ leased: 3, expired: 2, oldestExpiredSeconds: 61.4, reclaimed: 1 }),
    );
    expect(stale).toMatchObject({
      status: 'warn',
      details: { leased: 3, expired: 2, oldest_expired_seconds: 61, reclaimed: 1 },
    });
  });

  it('REQ-375: due work with no live worker fails; no due work or a worker is ok', () => {
    expect(queueCheck(snapshot({ due: 4, workers: [] }))).toMatchObject({
      status: 'fail',
      details: { due: 4, live_workers: 0 },
    });
    expect(queueCheck(snapshot({ due: 0, workers: [] })).status).toBe('ok');
    expect(queueCheck(snapshot({ due: 4 })).status).toBe('ok');
  });

  it('REQ-375: retention is off when not configured or unset; a backlog over ten batches warns', () => {
    expect(retentionCheck(null, null, null).status).toBe('off');
    const on = { batch: 500, purgeConfigured: true };
    expect(retentionCheck(on, null, null).status).toBe('off');
    expect(retentionCheck(on, 30, 5_000).status).toBe('ok');
    expect(retentionCheck(on, 30, 5_001)).toMatchObject({
      status: 'warn',
      details: { run_retention_days: 30, backlog: 5_001, backlog_capped: false, batch: 500 },
    });
    expect(retentionCheck(on, 30, HEALTH_LIMITS.retentionCountCap)).toMatchObject({
      details: { backlog_capped: true },
    });
    expect(retentionCheck(on, 30, HEALTH_LIMITS.retentionCountCap).summary).toContain('at least');
  });

  it('REQ-375: a retention backlog with no purge login warns, since nothing will be purged', () => {
    const noPurge = { batch: 500, purgeConfigured: false };
    expect(retentionCheck(noPurge, 30, 1).status).toBe('warn');
    expect(retentionCheck(noPurge, 30, 1).summary).toContain('DATABASE_PURGE_URL');
    expect(retentionCheck(noPurge, 30, 0).status).toBe('ok');
  });

  it('REQ-375: the retention backlog is read with the setting and the 10,000 cap', async () => {
    const { svc, calls } = service({
      days: 30,
      backlog: 12,
      retention: { batch: 500, purgeConfigured: true },
    });
    const res = await svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(calls).toEqual(['snapshot 60', 'backlog 30 10000']);
    expect(res.value.checks[3]).toMatchObject({ name: 'retention', status: 'ok' });
  });

  it('REQ-375: a pending migration fails; an applied one this api does not know warns', () => {
    expect(migrationsCheck(['a', 'b'], ['a', 'b']).status).toBe('ok');
    expect(migrationsCheck(['a', 'b', 'c'], ['a', 'b'])).toMatchObject({
      status: 'fail',
      details: { pending: ['c'], unknown: [] },
    });
    expect(migrationsCheck(['a'], ['a', 'z'])).toMatchObject({
      status: 'warn',
      details: { pending: [], unknown: ['z'] },
    });
  });

  it('REQ-375: no worker, mixed versions or feature sets, or a silent lease holder warns', () => {
    expect(workersCheck([]).status).toBe('warn');
    const a = { owner: 'a', version: 'v2', features: ['x', 'y'] };
    expect(workersCheck([a, { owner: 'b', version: 'v2', features: ['y', 'x'] }]).status).toBe(
      'ok',
    );
    const mixed = workersCheck([a, { owner: 'b', version: 'v1', features: ['x', 'y'] }]);
    expect(mixed).toMatchObject({ status: 'warn', details: { versions: ['v1', 'v2'] } });
    expect(workersCheck([a, { owner: 'b', version: 'v2', features: ['x'] }]).status).toBe('warn');
    const silent = workersCheck([a, { owner: 'old', version: null, features: null }]);
    expect(silent.status).toBe('warn');
    expect(silent.summary).toContain('old');
  });

  it('REQ-375: the top status is the worst check, and fail wins over warn', async () => {
    const warn = await service({ snap: snapshot({ workers: [] }) }).svc.check();
    if (!warn.ok) throw new Error('expected ok');
    expect(warn.value.status).toBe('warn');
    const failing = await service({ snap: snapshot({ workers: [], due: 2 }) }).svc.check();
    if (!failing.ok) throw new Error('expected ok');
    expect(failing.value.status).toBe('fail');
  });
});

describe('System health instance (REQ-433)', () => {
  it('REQ-433: the answer names the version, profile, start, uptime and KEK source', async () => {
    const svc = createHealthService({
      uow: {
        transaction: (fn) =>
          fn({
            health: {
              snapshot: () => Promise.resolve(snapshot()),
              retentionBacklog: () => Promise.resolve(0),
              lastBackup: () => Promise.resolve(null),
            },
            retention: { runRetentionDays: () => Promise.resolve(null) },
          }),
      },
      knownMigrations: ['0001_init', '0002_next'],
      retention: null,
      freshSeconds: 60,
      instance: {
        version: 'v2.1.0',
        profile: 'production',
        secretsKek: 'file',
        previousKeks: 1,
        uptimeSeconds: () => 90.5,
      },
      now: () => T0,
    });
    const res = await svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value.instance).toEqual({
      version: 'v2.1.0',
      profile: 'production',
      started_at: '2026-12-05T11:58:29.500Z',
      uptime_seconds: 90,
      secrets_kek: 'file',
      previous_keks: 1,
    });
  });

  it('REQ-474: the instance block says whether traces and error reports are on, never where to', async () => {
    const withTelemetry = createHealthService({
      uow: {
        transaction: (fn) =>
          fn({
            health: {
              snapshot: () => Promise.resolve(snapshot()),
              retentionBacklog: () => Promise.resolve(0),
              lastBackup: () => Promise.resolve(null),
            },
            retention: { runRetentionDays: () => Promise.resolve(null) },
          }),
      },
      knownMigrations: ['0001_init', '0002_next'],
      retention: null,
      freshSeconds: 60,
      instance: {
        version: null,
        profile: 'production',
        secretsKek: 'off',
        previousKeks: 0,
        uptimeSeconds: () => 1,
        telemetry: {
          tracing: true,
          otlpPreset: 'honeycomb',
          errorReporting: true,
          errorEnvironment: 'staging',
        },
      },
      now: () => T0,
    });
    const res = await withTelemetry.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value.instance?.telemetry).toEqual({
      tracing: true,
      otlp_preset: 'honeycomb',
      error_reporting: true,
      error_environment: 'staging',
    });
  });

  it('REQ-433: without instance facts the answer has no instance block', async () => {
    const { svc } = service({});
    const res = await svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value).not.toHaveProperty('instance');
  });

  it('REQ-433: no recorded backup is off and says how the scripts record one', () => {
    const off = backupCheck(null, new Date(T0));
    expect(off).toMatchObject({ name: 'backup', status: 'off', details: { last_backup: null } });
    expect(off.summary).toContain('pnpm db:backup');
  });

  it('REQ-433: a backup within 26 hours of the database clock is ok, older warns', async () => {
    const at = (hours: number): LastBackup => ({
      kind: 'dump',
      finishedAt: new Date(T0 - hours * 3_600_000),
      bytes: 2048,
    });
    const fresh = backupCheck(at(3), new Date(T0));
    expect(fresh).toMatchObject({
      status: 'ok',
      details: {
        kind: 'dump',
        finished_at: '2026-12-05T09:00:00.000Z',
        age_hours: 3,
        bytes: 2048,
      },
    });
    expect(backupCheck(at(26), new Date(T0)).status).toBe('ok');
    const stale = backupCheck(at(27), new Date(T0));
    expect(stale.status).toBe('warn');
    expect(stale.summary).toContain('dump');
    const { svc } = service({ backup: at(30) });
    const res = await svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value.checks.at(-1)).toMatchObject({ name: 'backup', status: 'warn' });
    expect(res.value.status).toBe('warn');
  });

  it('REQ-433: before the backup migration is applied the check is off and says to migrate', async () => {
    const check = backupCheck('unavailable', new Date(T0));
    expect(check).toMatchObject({ status: 'off', details: { last_backup: null } });
    expect(check.summary).toContain('pnpm db:migrate');
    const res = await service({ backup: 'unavailable' }).svc.check();
    if (!res.ok) throw new Error('expected ok');
    expect(res.value.checks.at(-1)).toMatchObject({ name: 'backup', status: 'off' });
  });
});
