import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { setWorkspace, withWorkspace } from '../datasource/workspace-session.js';
import type { Database } from '../schema/tables.js';
import type { EvalCase } from './eval-suite-repository.js';

/** An eval run a worker holds the lease on, with the suite version it runs (REQ-283). */
export interface ClaimedEvalRun {
  readonly id: string;
  readonly workspaceId: string;
  readonly model: string | null;
  /** The gateway route the run calls instead of a model (REQ-500 part three); null for none. */
  readonly route: string | null;
  /** The version it calls: picked at start or pinned by an earlier holder; null for neither. */
  readonly routeVersion: number | null;
  readonly prompt: string;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly cases: readonly EvalCase[];
  /** Case indexes that already have a result: a reclaimed run skips them. */
  readonly done: ReadonlySet<number>;
}

/** One case's result, as the worker stores it. */
export interface NewEvalResult {
  readonly caseIndex: number;
  readonly caseId: string;
  readonly outcome: 'pass' | 'fail' | 'error';
  readonly output: unknown;
  readonly mismatched: readonly string[];
  readonly errorCode: string | null;
  readonly modelReturned: string | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly costMicros: bigint | null;
  readonly latencyMs: number | null;
}

/** Micro-dollars per million tokens for a model, as ai_prices has it. */
export interface ModelPrice {
  readonly inputPerMillionMicros: bigint;
  readonly outputPerMillionMicros: bigint;
}

/** What one due schedule did when a worker fired it (REQ-500 part two). */
export interface EvalFire {
  readonly workspaceId: string;
  readonly suiteName: string;
  /** The occurrence it fired for: the next_fire_at it was due at. */
  readonly occurrence: Date;
  /**
   * `queued` made a run. The rest skip this occurrence and move on to the next: a run of the
   * suite is still queued or running (`overlap`), the workspace is at its active-run limit
   * (`limit`), the suite is gone (`no_suite`), a run for this occurrence already exists
   * (`duplicate`), or the stored cron can't be read any more (`bad_cron`, which also stops it).
   */
  readonly outcome: 'queued' | 'overlap' | 'limit' | 'no_suite' | 'duplicate' | 'bad_cron';
  readonly runId: string | null;
  readonly next: Date | null;
  /** Why the cron can't be read, for `bad_cron`; null otherwise. */
  readonly cronError: unknown;
}

/** A schedule whose fire threw and rolled back; it stays due and is tried again next call. */
export interface EvalFireError {
  readonly workspaceId: string;
  readonly suiteName: string;
  readonly error: unknown;
}

export interface FireOptions {
  /** Most schedules fired in one call; each is its own transaction. */
  readonly max: number;
  /** Runs queued or running a workspace may have, as the api's start counts them. */
  readonly activeLimit: number;
  /** The cron's next occurrence after `after`, null when it has none; throws on a bad cron. */
  readonly nextAfter: (cron: string, timezone: string, after: Date) => Date | null;
}

/**
 * The worker's side of eval runs (REQ-283 part two, D-1673), across every workspace like the
 * webhook sender. Every write after the claim is fenced on the lease owner and the `running`
 * state, so a worker whose lease lapsed, or whose run was cancelled, changes nothing.
 */
export interface EvalWorkRepository {
  /**
   * Leases the oldest queued run, or a running one whose lease lapsed, for `leaseSeconds`.
   * SKIP LOCKED, so two workers never take the same run. Null when none is due. Without
   * `routes` (a worker that can't open run keys), runs that call a route are left for another.
   * With `skipSuspendedOrgs` (multi mode, REQ-780), a suspended org's runs, queued or expired,
   * are left as they are until the suspension is lifted.
   */
  claim(
    owner: string,
    leaseSeconds: number,
    options?: { readonly routes: boolean; readonly skipSuspendedOrgs?: boolean },
  ): Promise<ClaimedEvalRun | null>;
  /**
   * Pins the route version a routed run's first answer came from, once; true when it is pinned
   * to `version` now. False when the lease was lost, the run was cancelled, or it holds another.
   */
  pinRoute(id: string, owner: string, version: number): Promise<boolean>;
  /** Extends the lease; false when it was lost or the run was cancelled. */
  heartbeat(id: string, owner: string, leaseSeconds: number): Promise<boolean>;
  /** Stores one case's result once; false when the lease was lost or the run was cancelled. */
  record(id: string, owner: string, result: NewEvalResult): Promise<boolean>;
  /** Ends the run; false when the lease was lost or the run was cancelled. */
  finish(
    id: string,
    owner: string,
    outcome:
      | { readonly state: 'succeeded' }
      | { readonly state: 'failed'; readonly code: string; readonly message: string },
  ): Promise<boolean>;
  /** Ends the lease now, leaving the run `running`, so the next claim takes it at once. */
  release(id: string, owner: string): Promise<void>;
  /**
   * Hands the run back for `seconds`: its lease ends then, not now, so newer runs are claimed in
   * the meantime instead of every worker retaking this one each poll.
   */
  defer(id: string, owner: string, seconds: number): Promise<void>;
  /** The price in force now for `model`, or null when it has none. */
  price(model: string): Promise<ModelPrice | null>;
  /**
   * Fires due eval schedules across workspaces, oldest due first, one transaction each. A
   * missed stretch fires once and moves on to the next occurrence after now (REQ-233's
   * catch-up rule).
   */
  fireDue(
    options: FireOptions,
  ): Promise<{ readonly fired: EvalFire[]; readonly failed: EvalFireError[] }>;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

// The api checked each case on save; anything else is a broken row, not a case to guess at.
function readCase(v: unknown): EvalCase {
  const id = v !== null && typeof v === 'object' && 'id' in v ? v.id : undefined;
  // case_id's CHECK, so a broken row fails the claim rather than every result insert.
  if (
    !isObject(v) ||
    typeof id !== 'string' ||
    id.length < 1 ||
    id.length > 64 ||
    !isObject(v['input'])
  ) {
    throw new Error('eval case is not {id, input, expected}');
  }
  const expected = v['expected'];
  if (!isObject(expected)) throw new Error('eval case expected is not an object');
  const fields: Record<string, string | number | boolean | null> = {};
  for (const [k, value] of Object.entries(expected)) {
    if (!isScalar(value)) throw new Error('eval case expected holds a non-scalar');
    fields[k] = value;
  }
  return { id, input: v['input'], expected: fields };
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

/**
 * The eval queue spans workspaces like the job claim, so every statement runs in a transaction
 * naming `workspaceId`: the worker passes '*' (REQ-714), and the worker's workspace policies
 * then let it through.
 */
export function createEvalWorkRepository(
  pool: Kysely<Database>,
  workspaceId: string,
): EvalWorkRepository {
  const inScope = <T>(fn: (db: Kysely<Database>) => Promise<T>): Promise<T> =>
    withWorkspace(pool, workspaceId, fn);
  // One schedule, one transaction. Lock order: the schedule row (SKIP LOCKED, so another
  // worker's fire is never waited on), then the workspace's eval-run advisory lock, the same
  // one the api's start takes, so the active count can't change before the insert commits.
  async function fireOne(
    options: FireOptions,
    skip: readonly string[],
    took: (ws: string, suite: string) => void,
  ): Promise<EvalFire | null> {
    return pool.transaction().execute(async (trx) => {
      await setWorkspace(trx, workspaceId);
      const due = await sql<{
        workspace_id: string;
        suite_name: string;
        cron: string;
        timezone: string;
        next_fire_at: Date;
        now: Date;
      }>`
        SELECT workspace_id, suite_name, cron, timezone, next_fire_at, now() AS now
          FROM eval_schedules
         WHERE paused_at IS NULL AND next_fire_at <= now()
           AND workspace_id || '/' || suite_name <> ALL(${[...skip]}::text[])
           -- An archived workspace starts nothing new; its due schedule fires once on restore.
           AND workspace_id NOT IN (SELECT relay_archived_workspace_ids())
         ORDER BY next_fire_at
         LIMIT 1
           FOR UPDATE SKIP LOCKED`.execute(trx);
      const s = due.rows[0];
      if (s === undefined) return null;
      took(s.workspace_id, s.suite_name);
      const occurrence = s.next_fire_at;
      let next: Date | null;
      let cronError: unknown = null;
      let bad = false;
      try {
        next = options.nextAfter(s.cron, s.timezone, s.now);
      } catch (err) {
        // The api checked it on save; a cron that stops parsing stops the schedule, and the
        // caller logs why.
        next = null;
        bad = true;
        cronError = err;
      }
      const fired = await queueFor(trx, s.workspace_id, s.suite_name, occurrence, bad, options);
      await trx
        .updateTable('eval_schedules')
        .set({
          next_fire_at: next,
          // Only a fire that queued a run moves these, so a skipped occurrence never looks like
          // a run that went missing.
          ...(fired.runId === null
            ? {}
            : { last_fired_at: sql<Date>`now()`, last_run_id: fired.runId }),
        })
        .where('workspace_id', '=', s.workspace_id)
        .where('suite_name', '=', s.suite_name)
        .execute();
      return {
        workspaceId: s.workspace_id,
        suiteName: s.suite_name,
        occurrence,
        outcome: fired.outcome,
        runId: fired.runId,
        next,
        cronError,
      };
    });
  }

  async function queueFor(
    trx: Kysely<Database>,
    ws: string,
    suite: string,
    occurrence: Date,
    bad: boolean,
    options: FireOptions,
  ): Promise<Pick<EvalFire, 'outcome' | 'runId'>> {
    if (bad) return { outcome: 'bad_cron', runId: null };
    const latest = await trx
      .selectFrom('eval_suites')
      .select(['version', 'model', 'case_count'])
      .where('workspace_id', '=', ws)
      .where('name', '=', suite)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (latest === undefined) return { outcome: 'no_suite', runId: null };
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.eval_runs:${ws}`}, 0))`.execute(
      trx,
    );
    const active = await trx
      .selectFrom('eval_runs')
      .select([
        (eb) => eb.fn.countAll<string>().as('n'),
        sql<string>`count(*) FILTER (WHERE suite_name = ${suite})`.as('mine'),
      ])
      .where('workspace_id', '=', ws)
      .where('state', 'in', ['queued', 'running'])
      .executeTakeFirstOrThrow();
    // REQ-233's overlap rule: a schedule never stacks runs of the same suite.
    if (Number(active.mine) > 0) return { outcome: 'overlap', runId: null };
    if (Number(active.n) >= options.activeLimit) return { outcome: 'limit', runId: null };
    const inserted = await sql<{ id: string }>`
      INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total,
                             scheduled_for)
      VALUES (${`evr_${randomUUID()}`}, ${ws}, ${suite}, ${latest.version}, ${latest.model},
              ${latest.case_count}, ${occurrence})
      ON CONFLICT DO NOTHING
      RETURNING id`.execute(trx);
    const row = inserted.rows[0];
    return row === undefined
      ? { outcome: 'duplicate', runId: null }
      : { outcome: 'queued', runId: row.id };
  }

  const repo: EvalWorkRepository = {
    async claim(owner, leaseSeconds, options) {
      // A run whose suite can't be read is ended after the claim commits, in its own statement,
      // as it was before the claim ran in a transaction.
      const unreadable: { run: { id: string; message: string } | null } = { run: null };
      const claimed = await inScope(async (db) => {
        const routes = options?.routes ?? false;
        // Empty, with no whitespace of its own, when off: single mode sends the claim unchanged.
        const notSuspended =
          options?.skipSuspendedOrgs === true
            ? sql`
               AND r.workspace_id <> ALL ((SELECT relay_suspended_workspace_ids())::text[])`
            : sql``;
        const res = await sql<{
          id: string;
          workspace_id: string;
          model: string | null;
          route: string | null;
          route_version: number | null;
          prompt: string;
          output_schema: unknown;
          cases: unknown;
          done: number[];
        }>`
          WITH due AS (
            SELECT r.id FROM eval_runs r
             WHERE (r.state = 'queued'
                OR (r.state = 'running' AND r.lease_expires_at <= now()))
               AND (${routes} OR r.route IS NULL)${notSuspended}
             ORDER BY r.created_at
             LIMIT 1
               FOR UPDATE SKIP LOCKED
          ), leased AS (
            UPDATE eval_runs r
               SET state = 'running',
                   started_at = coalesce(r.started_at, now()),
                   lease_owner = ${owner},
                   lease_expires_at = now() + make_interval(secs => ${leaseSeconds})
              FROM due
             WHERE r.id = due.id
            RETURNING r.id, r.workspace_id, r.suite_name, r.suite_version, r.model, r.route,
                      r.route_version
          )
          SELECT l.id, l.workspace_id, l.model, l.route, l.route_version, s.prompt, s.output_schema, s.cases,
                 coalesce((SELECT array_agg(e.case_index) FROM eval_results e WHERE e.run_id = l.id),
                          '{}') AS done
            FROM leased l
            JOIN eval_suites s ON s.workspace_id = l.workspace_id AND s.name = l.suite_name
                              AND s.version = l.suite_version`.execute(db);
        const row = res.rows[0];
        if (row === undefined) return null;
        let cases: EvalCase[];
        try {
          if (!isObject(row.output_schema)) throw new Error('output_schema is not an object');
          if (!Array.isArray(row.cases)) throw new Error('cases is not an array');
          const raw: readonly unknown[] = row.cases;
          cases = raw.map(readCase);
        } catch (err) {
          // A broken suite row would fail every claim of this run; end it rather than loop.
          unreadable.run = {
            id: row.id,
            message: `the suite version can't be read: ${err instanceof Error ? err.message : String(err)}`,
          };
          return null;
        }
        return {
          id: row.id,
          workspaceId: row.workspace_id,
          model: row.model,
          route: row.route,
          routeVersion: row.route_version,
          prompt: row.prompt,
          outputSchema: isObject(row.output_schema) ? row.output_schema : {},
          cases,
          done: new Set(row.done),
        };
      });
      if (unreadable.run !== null) {
        const { id, message } = unreadable.run;
        await repo.finish(id, owner, { state: 'failed', code: 'eval_suite_unreadable', message });
      }
      return claimed;
    },

    pinRoute(id, owner, version) {
      return inScope(async (db) => {
        // Fenced like every write after the claim; a version already pinned is never moved.
        const row = await db
          .updateTable('eval_runs')
          .set({ route_version: sql<number>`coalesce(route_version, ${version}::integer)` })
          .where('id', '=', id)
          .where('lease_owner', '=', owner)
          .where('state', '=', 'running')
          .where('route', 'is not', null)
          .returning('route_version')
          .executeTakeFirst();
        return row?.route_version === version;
      });
    },

    heartbeat(id, owner, leaseSeconds) {
      return inScope(async (db) => {
        const row = await db
          .updateTable('eval_runs')
          .set({ lease_expires_at: sql<Date>`now() + make_interval(secs => ${leaseSeconds})` })
          .where('id', '=', id)
          .where('lease_owner', '=', owner)
          .where('state', '=', 'running')
          .returning('id')
          .executeTakeFirst();
        return row !== undefined;
      });
    },

    record(id, owner, r) {
      return inScope(async (db) => {
        // INSERT ... SELECT from the run itself: no row comes back unless this worker still holds
        // it, and the primary key keeps a case from being scored twice.
        const res = await sql<{ case_index: number }>`
          INSERT INTO eval_results (run_id, workspace_id, case_index, case_id, outcome, output,
            mismatched, error_code, model_returned, prompt_tokens, completion_tokens, cost_micros,
            latency_ms)
          SELECT r.id, r.workspace_id, ${r.caseIndex}, ${r.caseId}, ${r.outcome},
                 ${r.output === null ? null : JSON.stringify(r.output)}::jsonb,
                 ${[...r.mismatched]}::text[], ${r.errorCode},
                 ${r.modelReturned === null ? null : clip(r.modelReturned, 200)},
                 ${r.promptTokens}, ${r.completionTokens},
                 ${r.costMicros === null ? null : r.costMicros.toString()}::bigint, ${r.latencyMs}
            FROM eval_runs r
           WHERE r.id = ${id} AND r.lease_owner = ${owner} AND r.state = 'running'
          ON CONFLICT (run_id, case_index) DO NOTHING
          RETURNING case_index`.execute(db);
        if (res.rows.length > 0) return true;
        // Nothing inserted: the lease is gone, or a lapsed holder already scored this case.
        const held = await db
          .selectFrom('eval_runs')
          .select('id')
          .where('id', '=', id)
          .where('lease_owner', '=', owner)
          .where('state', '=', 'running')
          .executeTakeFirst();
        return held !== undefined;
      });
    },

    finish(id, owner, outcome) {
      return inScope(async (db) => {
        const row = await db
          .updateTable('eval_runs')
          .set({
            state: outcome.state,
            finished_at: sql<Date>`now()`,
            lease_owner: null,
            lease_expires_at: null,
            ...(outcome.state === 'failed'
              ? { error_code: clip(outcome.code, 100), error_message: clip(outcome.message, 500) }
              : {}),
          })
          .where('id', '=', id)
          .where('lease_owner', '=', owner)
          .where('state', '=', 'running')
          .returning('id')
          .executeTakeFirst();
        return row !== undefined;
      });
    },

    defer(id, owner, seconds) {
      return inScope(async (db) => {
        await db
          .updateTable('eval_runs')
          .set({ lease_expires_at: sql<Date>`now() + make_interval(secs => ${seconds})` })
          .where('id', '=', id)
          .where('lease_owner', '=', owner)
          .where('state', '=', 'running')
          .execute();
      });
    },

    release(id, owner) {
      return inScope(async (db) => {
        await db
          .updateTable('eval_runs')
          .set({ lease_expires_at: sql<Date>`now()` })
          .where('id', '=', id)
          .where('lease_owner', '=', owner)
          .where('state', '=', 'running')
          .execute();
      });
    },

    price(model) {
      return inScope(async (db) => {
        const row = await db
          .selectFrom('ai_prices')
          .select([
            sql<string>`input_per_million_micros::text`.as('input'),
            sql<string>`output_per_million_micros::text`.as('output'),
          ])
          .where('model', '=', model)
          .where('effective_from', '<=', sql<Date>`now()`)
          .orderBy('effective_from', 'desc')
          .limit(1)
          .executeTakeFirst();
        return row === undefined
          ? null
          : {
              inputPerMillionMicros: BigInt(row.input),
              outputPerMillionMicros: BigInt(row.output),
            };
      });
    },

    async fireDue(options) {
      const fired: EvalFire[] = [];
      const failed: EvalFireError[] = [];
      // A schedule whose fire throws is left out for the rest of this call, so one broken row
      // can't hold up the others; it stays due and is tried again next call.
      const skip: string[] = [];
      while (fired.length + failed.length < options.max) {
        // Set by fireOne once it holds a row, so a throw after that names the schedule.
        const taken: { row: { readonly ws: string; readonly suite: string } | null } = {
          row: null,
        };
        try {
          const one = await fireOne(options, skip, (ws, suite) => {
            taken.row = { ws, suite };
          });
          if (one === null) break;
          fired.push(one);
        } catch (error) {
          // Nothing was taken (the database itself failed): let the caller see it.
          if (taken.row === null) throw error;
          const { ws, suite } = taken.row;
          skip.push(`${ws}/${suite}`);
          failed.push({ workspaceId: ws, suiteName: suite, error });
        }
      }
      return { fired, failed };
    },
  };
  return repo;
}
