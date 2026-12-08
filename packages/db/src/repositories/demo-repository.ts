import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { RunStatus } from './run-repository.js';
import type { WorkspaceScope } from './tenancy.js';

export interface DemoVisitorRecord {
  readonly id: string;
  readonly expiresAt: Date;
}

export interface NewDemoVisitor {
  /** `dv_` and a UUID. */
  readonly id: string;
  readonly tokenHash: Buffer;
  readonly addressHash: Buffer;
  readonly ttlSeconds: number;
}

/** A run whose visitor has expired, for the trial sweep to end and erase. */
export interface ExpiredDemoRun {
  readonly runId: string;
  readonly status: RunStatus;
  /** A cancel was already asked of its worker, so asking again changes nothing. */
  readonly cancelRequested: boolean;
}

/**
 * How long past expiry a visitor row is kept with no runs. A start that passed the token check
 * just before expiry links its run a moment later; deleting the visitor in between would drop
 * or refuse that link and leave a run the sweep can't find.
 */
const DROP_GRACE_SECONDS = 600;

export interface DemoRunRecord {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: RunStatus;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

/** Expired visitors removed per new visitor, so one sweep never holds a long delete. */
const SWEEP_BATCH = 500;

/**
 * The hosted trial's visitors and the runs each started (REQ-486, D-1454). A visitor's token is
 * kept as its SHA-256 only, so the table alone can't act as anyone.
 */
export interface DemoRepository {
  /**
   * Sweeps a batch of expired visitors that have no runs left, then adds this one unless `perHour` visitors from the
   * same address were added in the last hour; null then. The count and insert are one
   * statement, but two at once can both pass the count, so the limit can overshoot by the
   * number of requests racing.
   */
  addVisitor(visitor: NewDemoVisitor, perHour: number): Promise<DemoVisitorRecord | null>;
  /** The visitor holding this token, while it hasn't expired; null otherwise. */
  visitorFor(tokenHash: Buffer): Promise<DemoVisitorRecord | null>;
  /** How many runs the visitor started in the last `seconds`. */
  startsSince(visitorId: string, seconds: number): Promise<number>;
  /**
   * Demo runs started in the last `seconds` that are queued or running, across every visitor:
   * the load on the workers. A run parked on an approval costs no worker, so it holds no slot;
   * otherwise a few visitors could park runs and keep everyone else out for a day.
   */
  activeRuns(seconds: number): Promise<number>;
  /** Links a run to the visitor who started it; linking the same run again does nothing. */
  recordRun(runId: string, visitorId: string): Promise<void>;
  /** The visitor's runs, newest first. */
  runsOf(visitorId: string, limit: number): Promise<readonly DemoRunRecord[]>;
  /** Whether the visitor started this run. */
  owns(visitorId: string, runId: string): Promise<boolean>;
  /** Up to `limit` runs of expired visitors, oldest first: what the trial sweep clears. */
  expiredRuns(limit: number): Promise<readonly ExpiredDemoRun[]>;
  /** Deletes up to `limit` visitors expired over ten minutes ago with no runs left; returns how many went. */
  dropExpired(limit: number): Promise<number>;
}

export function createDemoRepository(db: Kysely<Database>, scope: WorkspaceScope): DemoRepository {
  const ws = scope.workspaceId;

  // A visitor with runs left keeps its row: deleting it would drop the links, and the sweep
  // could no longer find its runs to end and erase (D-1457).
  async function dropExpired(limit: number): Promise<number> {
    const gone = await db
      .deleteFrom('demo_visitors')
      .where('workspace_id', '=', ws)
      .where(
        'id',
        'in',
        db
          .selectFrom('demo_visitors as v')
          .select('v.id')
          .where('v.workspace_id', '=', ws)
          .where(
            'v.expires_at',
            '<=',
            sql<Date>`now() - make_interval(secs => ${DROP_GRACE_SECONDS})`,
          )
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('demo_runs as d')
                  .select('d.run_id')
                  .whereRef('d.visitor_id', '=', 'v.id')
                  .whereRef('d.workspace_id', '=', 'v.workspace_id'),
              ),
            ),
          )
          .orderBy('v.id')
          // No FOR UPDATE: it needs an UPDATE grant the api doesn't hold. Two sweeps at once
          // can deadlock; the unit of work retries a deadlock once.
          .limit(limit),
      )
      .executeTakeFirst();
    return Number(gone.numDeletedRows);
  }

  return {
    dropExpired,

    async expiredRuns(limit) {
      const rows = await db
        .selectFrom('demo_runs as d')
        .innerJoin('demo_visitors as v', (j) =>
          j.onRef('v.id', '=', 'd.visitor_id').onRef('v.workspace_id', '=', 'd.workspace_id'),
        )
        .innerJoin('runs as r', (j) =>
          j.onRef('r.id', '=', 'd.run_id').onRef('r.workspace_id', '=', 'd.workspace_id'),
        )
        .select(['r.id', 'r.status', 'r.cancel_requested_at'])
        .where('d.workspace_id', '=', ws)
        .where('v.expires_at', '<=', sql<Date>`now()`)
        .orderBy('d.created_at')
        .orderBy('d.run_id')
        .limit(limit)
        .execute();
      return rows.map((r) => ({
        runId: r.id,
        status: r.status,
        cancelRequested: r.cancel_requested_at !== null,
      }));
    },

    async addVisitor(v, perHour) {
      await dropExpired(SWEEP_BATCH);
      const recent = db
        .selectFrom('demo_visitors')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ws)
        .where('address_hash', '=', v.addressHash)
        .where('created_at', '>', sql<Date>`now() - interval '1 hour'`);
      const row = await db
        .insertInto('demo_visitors')
        .columns(['id', 'workspace_id', 'token_hash', 'address_hash', 'expires_at'])
        .expression(
          db
            .selectNoFrom([
              sql<string>`${v.id}`.as('id'),
              sql<string>`${ws}`.as('workspace_id'),
              sql<Buffer>`${v.tokenHash}::bytea`.as('token_hash'),
              sql<Buffer>`${v.addressHash}::bytea`.as('address_hash'),
              sql<Date>`now() + make_interval(secs => ${v.ttlSeconds}::integer)`.as('expires_at'),
            ])
            .where(sql<number>`(${recent})`, '<', perHour),
        )
        .returning(['id', 'expires_at'])
        .executeTakeFirst();
      return row === undefined ? null : { id: row.id, expiresAt: row.expires_at };
    },

    async visitorFor(tokenHash) {
      const row = await db
        .selectFrom('demo_visitors')
        .select(['id', 'expires_at'])
        .where('workspace_id', '=', ws)
        .where('token_hash', '=', tokenHash)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return row === undefined ? null : { id: row.id, expiresAt: row.expires_at };
    },

    async startsSince(visitorId, seconds) {
      const row = await db
        .selectFrom('demo_runs')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ws)
        .where('visitor_id', '=', visitorId)
        .where('created_at', '>', sql<Date>`now() - make_interval(secs => ${seconds}::integer)`)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async activeRuns(seconds) {
      const row = await db
        .selectFrom('demo_runs as d')
        .innerJoin('runs as r', 'r.id', 'd.run_id')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('d.workspace_id', '=', ws)
        .where('d.created_at', '>', sql<Date>`now() - make_interval(secs => ${seconds}::integer)`)
        .where('r.status', 'in', ['queued', 'running'])
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async recordRun(runId, visitorId) {
      await db
        .insertInto('demo_runs')
        .values({ run_id: runId, workspace_id: ws, visitor_id: visitorId })
        // A recovery retried, or two at once, resolves the same child: link it once (REQ-585).
        .onConflict((oc) => oc.column('run_id').doNothing())
        .execute();
    },

    async runsOf(visitorId, limit) {
      const rows = await db
        .selectFrom('demo_runs as d')
        .innerJoin('runs as r', 'r.id', 'd.run_id')
        .select(['r.id', 'r.workflow_id', 'r.status', 'r.created_at', 'r.finished_at'])
        .where('d.workspace_id', '=', ws)
        .where('d.visitor_id', '=', visitorId)
        .orderBy('d.created_at', 'desc')
        .orderBy('d.run_id', 'desc')
        .limit(limit)
        .execute();
      return rows.map((r) => ({
        runId: r.id,
        workflowId: r.workflow_id,
        status: r.status,
        createdAt: r.created_at,
        finishedAt: r.finished_at,
      }));
    },

    async owns(visitorId, runId) {
      const row = await db
        .selectFrom('demo_runs')
        .select('run_id')
        .where('workspace_id', '=', ws)
        .where('visitor_id', '=', visitorId)
        .where('run_id', '=', runId)
        .executeTakeFirst();
      return row !== undefined;
    },
  };
}
