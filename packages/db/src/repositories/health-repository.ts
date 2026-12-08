import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** A live worker as System health shows it; a lease holder from before the guard has no version. */
export interface HealthWorker {
  readonly owner: string;
  readonly version: string | null;
  readonly features: readonly string[] | null;
}

/** Instance-wide numbers for System health (REQ-375), from `relay_health_snapshot`. */
export interface HealthSnapshot {
  readonly dbNow: Date;
  readonly leased: number;
  readonly expired: number;
  /** Null when no lease has expired. */
  readonly oldestExpiredSeconds: number | null;
  readonly reclaimed: number;
  readonly due: number;
  readonly workers: readonly HealthWorker[];
  readonly migrations: readonly string[];
}

/** The newest backup the backup scripts recorded (REQ-433 part two). */
export interface LastBackup {
  readonly kind: 'dump' | 'pitr_base';
  readonly finishedAt: Date;
  readonly bytes: number;
}

export interface HealthRepository {
  snapshot(freshSeconds: number): Promise<HealthSnapshot>;
  /** Null when none was recorded; `unavailable` before the backup migration is applied. */
  lastBackup(): Promise<LastBackup | null | 'unavailable'>;
  /**
   * This workspace's finished runs older than `days`, counted up to `cap` so a large backlog
   * costs a bounded scan of the purge's own index.
   */
  retentionBacklog(days: number, cap: number): Promise<number>;
}

interface SnapshotRow {
  db_now: Date;
  leased: string;
  expired: string;
  oldest_expired_seconds: number | null;
  reclaimed: string;
  due: string;
  workers: unknown;
  migrations: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function workersOf(raw: unknown): HealthWorker[] {
  if (!Array.isArray(raw)) throw new Error('relay_health_snapshot: workers is not an array');
  return raw.map((w: unknown) => {
    if (!isRecord(w) || typeof w.owner !== 'string') {
      throw new Error('relay_health_snapshot: a worker row has no owner');
    }
    const features = Array.isArray(w.features)
      ? w.features.filter((f): f is string => typeof f === 'string')
      : null;
    return {
      owner: w.owner,
      version: typeof w.version === 'string' ? w.version : null,
      features,
    };
  });
}

export function createHealthRepository(db: Kysely<Database>): HealthRepository {
  return {
    async lastBackup() {
      // An api ahead of `db:migrate` must still answer, so the migrations check can say why.
      const has = await sql<{ present: boolean }>`
        SELECT to_regprocedure('relay_last_backup()') IS NOT NULL AS present`.execute(db);
      if (has.rows[0]?.present !== true) return 'unavailable';
      const res = await sql<{ kind: string; finished_at: Date; bytes: string }>`
        SELECT * FROM relay_last_backup()`.execute(db);
      const row = res.rows[0];
      if (row === undefined) return null;
      if (row.kind !== 'dump' && row.kind !== 'pitr_base') {
        throw new Error(`relay_last_backup: unknown kind ${row.kind}`);
      }
      return { kind: row.kind, finishedAt: row.finished_at, bytes: Number(row.bytes) };
    },
    async snapshot(freshSeconds) {
      const res = await sql<SnapshotRow>`
        SELECT * FROM relay_health_snapshot(${freshSeconds})`.execute(db);
      const row = res.rows[0];
      if (row === undefined) throw new Error('relay_health_snapshot returned no row');
      return {
        dbNow: row.db_now,
        leased: Number(row.leased),
        expired: Number(row.expired),
        oldestExpiredSeconds: row.oldest_expired_seconds,
        reclaimed: Number(row.reclaimed),
        due: Number(row.due),
        workers: workersOf(row.workers),
        migrations: row.migrations,
      };
    },
    async retentionBacklog(days, cap) {
      // Row security holds the api to its own workspace; the same rows the purge would take.
      const res = await sql<{ n: string }>`
        SELECT count(*) AS n FROM (
          SELECT 1 FROM runs
           WHERE finished_at IS NOT NULL
             AND finished_at < now() - make_interval(days => ${days})
           LIMIT ${cap}
        ) backlog`.execute(db);
      return Number(res.rows[0]?.n ?? 0);
    },
  };
}
