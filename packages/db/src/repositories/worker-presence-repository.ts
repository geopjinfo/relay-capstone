import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** A live worker that can't run some feature; `workerVersion` is null for a pre-guard worker. */
export interface LackingWorker {
  readonly owner: string;
  readonly workerVersion: string | null;
}

export interface WorkerAnnouncement {
  readonly owner: string;
  readonly workerVersion: string;
  readonly features: readonly string[];
}

/**
 * Worker presence for the rolling-deploy guard (REQ-223b, D-313). The worker announces itself
 * on start and on an interval, and leaves on a clean stop; the api asks which live workers lack
 * a feature before turning it on. Each call is one statement, outside any lease.
 */
export interface WorkerPresenceRepository {
  /** Inserts or refreshes this worker's row; `seen_at` is the database's now(). */
  announce(worker: WorkerAnnouncement): Promise<void>;
  /** Removes this worker's row, so a clean stop isn't counted as live until it goes stale. */
  leave(owner: string): Promise<void>;
  /**
   * Live workers that don't declare `feature`: announced within `freshSeconds`, or holding an
   * unexpired lease without a fresh row (a worker from before the guard). Sorted by owner.
   */
  lacking(feature: string, freshSeconds: number): Promise<LackingWorker[]>;
}

export function createWorkerPresenceRepository(db: Kysely<Database>): WorkerPresenceRepository {
  return {
    async announce(worker) {
      const features = [...new Set(worker.features)].sort();
      await db
        .insertInto('worker_presence')
        .values({
          owner: worker.owner,
          worker_version: worker.workerVersion,
          features,
        })
        .onConflict((oc) =>
          oc.column('owner').doUpdateSet({
            worker_version: worker.workerVersion,
            features,
            seen_at: sql<Date>`now()`,
          }),
        )
        .execute();
    },
    async leave(owner) {
      await db.deleteFrom('worker_presence').where('owner', '=', owner).execute();
    },
    async lacking(feature, freshSeconds) {
      const rows = await sql<{ owner: string; worker_version: string | null }>`
        SELECT owner, worker_version FROM relay_workers_lacking(${feature}, ${freshSeconds})
         ORDER BY owner`.execute(db);
      return rows.rows.map((r) => ({ owner: r.owner, workerVersion: r.worker_version }));
    },
  };
}
