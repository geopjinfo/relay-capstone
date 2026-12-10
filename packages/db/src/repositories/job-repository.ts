import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { Lease } from '@relay/engine';
import { z } from 'zod';
import { RepositoryError } from '../errors.js';
import type { Database, JobStateColumn } from '../schema/tables.js';
import { requireLeasedRow, toSafeInt } from './lease-guard.js';
import type { WorkspaceScope } from './tenancy.js';

export type ClaimOutcome = {
  readonly kind: 'claimed';
  readonly lease: Lease;
  /** The run's reclaim count after this claim. */
  readonly reclaimCount: number;
  /** The last unexpected runner error on this job, cleared by the next checkpoint (REQ-072). */
  readonly lastError: string | null;
  /**
   * How long the job had been claimable, on the database clock: since `run_at`, or since the
   * old lease expired for a reclaim. Feeds relay_step_schedule_to_start_seconds.
   */
  readonly waitedMs: number;
  /** The run's workspace, which the worker acts in for this lease (REQ-714 part two). */
  readonly workspaceId: string;
  /** The job's org, which picks the org egress exception for its calls (REQ-719); null if unset. */
  readonly orgId: string | null;
};

/**
 * Which orgs' jobs a claim may take (REQ-780 part two, D-2265), and so which the queue counts
 * include (D-2269). Multi mode passes `skipSuspendedOrgs`, so a suspended org's due jobs and
 * expired leases stay as they are until the suspension is lifted, and the counts leave them out;
 * without it the statements are the ones before suspension.
 */
export interface ClaimFilter {
  readonly skipSuspendedOrgs: boolean;
}

/**
 * The keyed claim found a due job but couldn't take it this time: another transaction holds its
 * key's lock, or the key filled up after the probe looked (REQ-264). Not an empty queue, so the
 * caller polls again at once.
 */
export interface ClaimContended {
  readonly kind: 'contended';
}

/** A run's concurrency key and its limit, as the job stores them (REQ-264). */
export interface JobConcurrency {
  readonly key: string;
  readonly limit: number;
}

/** A run's throttle, as the job stores it until the claim admits it (REQ-266). */
export interface JobThrottle {
  readonly key: string;
  readonly limit: number;
  readonly periodMs: number;
}

/** Due ready jobs of the orgs with the most, and the rest summed (relay_org_jobs_due, REQ-745). */
export interface DueByOrg {
  /**
   * At most the asked-for number of orgs, most due first, ties by org id; none with 0 due. Each
   * count stops at ORG_DUE_CAP, so a value at the cap means at least that many.
   */
  readonly top: readonly { readonly orgId: string; readonly due: number }[];
  /** Every other org's due ready jobs together, each counted no further than the cap. */
  readonly other: number;
  /**
   * The read spent its whole ORG_DUE_BUDGET: orgs past that point in org id order are left out
   * and the last one walked may be undercounted, so every value is a lower bound.
   */
  readonly partial: boolean;
}

/** Each org's due count stops here; relay_org_jobs_due at this value means "at least" (REQ-745). */
export const ORG_DUE_CAP = 10_000;
/**
 * The whole read's budget in index entries: one per org probed plus every due job counted. With
 * the cap it bounds the read whatever the number of flooded orgs, as the KEDA count's 100,000.
 */
export const ORG_DUE_BUDGET = 100_000;
/**
 * How much of the suspended orgs' due jobs and expired leases the multi-mode due count reads to
 * take off (D-2269); its unfiltered scan reads up to the 100,000 cap plus this.
 */
const SUSPENDED_WORK_CAP = 100_000;
/** Taken per read with pg_try_advisory_xact_lock, so at most one worker's read runs at a time. */
const ORG_DUE_LOCK = 7_450_745;

/** Jobs not yet done, by state (relay_queue_depth). */
export type QueueDepth = Readonly<Record<Exclude<JobStateColumn, 'done'>, number>>;

/** The job row as a caller outside the worker sees it, under its row lock. */
export interface LockedJob {
  readonly state: JobStateColumn;
  readonly leaseVersion: number;
  readonly runAt: Date;
}

/** A due job held back by its full concurrency key (REQ-382). */
export interface JobWaitReason {
  readonly kind: 'concurrency_key';
  readonly key: string;
  readonly limit: number;
  /** The key's other jobs that hold a lease, expired or not, as the recount counts them. */
  readonly leased: number;
}

export interface JobRepository {
  /**
   * The queue entry for a new run: `ready` and due now, in the trigger's transaction.
   * `priorityMs` is its priority credit (REQ-265), 0 unless RELAY_PRIORITY.
   */
  enqueue(
    runId: string,
    priorityMs?: number,
    concurrency?: JobConcurrency,
    throttle?: JobThrottle,
  ): Promise<void>;
  /**
   * `enqueue` with RELAY_INTAKE_HOLD on (REQ-385): the workspace is written explicitly, and a run
   * of a held workflow goes in `parked` with `intake_held_at` set, as the caller's gate decided
   * under the workflow's KEY SHARE lock. Flag off keeps `enqueue`'s statement unchanged. A held
   * job keeps its concurrency key (REQ-264) and its throttle (REQ-266), so release hands the keyed
   * claim an ordinary keyed job, admitted through its window as before.
   */
  enqueueAtIntake(
    runId: string,
    priorityMs: number,
    held: boolean,
    concurrency?: JobConcurrency,
    throttle?: JobThrottle,
  ): Promise<void>;
  /**
   * Claims the next due job with SKIP LOCKED, an expired lease included, and moves its run to
   * `running`, in that lock order (jobs, then runs). Null when nothing is due. Only runs whose
   * `required_features` are all in `features` qualify (REQ-223b, D-313); with none declared,
   * only runs that need nothing do, which is every v1-shaped run.
   */
  claimNext(
    owner: string,
    leaseMs: number,
    features?: readonly string[],
    filter?: ClaimFilter,
  ): Promise<ClaimOutcome | null>;
  /**
   * claimNext for a worker with RELAY_CONCURRENCY_KEYS (REQ-264, D-1694, D-1695): the same probes,
   * except a job whose key already has `concurrency_limit` leased jobs is skipped, and a keyed job
   * is leased only under its key's transaction lock after a recount. One candidate per call;
   * `contended` when that candidate couldn't be taken. Lock order: jobs, the key lock, runs.
   * A job with a throttle (REQ-266, D-1697, D-1698) is skipped while its key's window is full,
   * and admitted under the throttle key's lock by counting it into the window; admission clears
   * the throttle. Lock order then: jobs, the concurrency lock, the throttle lock,
   * throttle_buckets, runs.
   */
  claimKeyed(
    owner: string,
    leaseMs: number,
    features?: readonly string[],
    filter?: ClaimFilter,
  ): Promise<ClaimOutcome | ClaimContended | null>;
  /**
   * claimNext for a worker with RELAY_FAIR_CLAIM (REQ-742, D-2014): an expired lease first, as
   * claimNext; otherwise the oldest due ready job of the org that has the fewest live leases and,
   * among those, was served longest ago, skipping orgs at `orgCap` live leases (null: no cap).
   * The cap is soft: claims racing in one org each count committed leases only.
   * With one org it takes the same job claimNext would. Lock order: jobs, runs, org_claim_marks.
   * With `planCaps` (multi mode, REQ-744) an org is also skipped at its plan's `running_jobs`
   * live leases: an implicit org-wide concurrency key. A reclaim ignores both caps.
   * A suspended org is dropped from the org list, so it is never probed (REQ-780, D-2265).
   */
  claimFair(
    owner: string,
    leaseMs: number,
    orgCap: number | null,
    features?: readonly string[],
    filter?: ClaimFilter,
    planCaps?: boolean,
  ): Promise<ClaimOutcome | null>;
  /** Claims up to limit jobs, with the same eligibility and transaction contract as claimNext. */
  claimBatch(
    owner: string,
    leaseMs: number,
    limit: number,
    features?: readonly string[],
    filter?: ClaimFilter,
  ): Promise<ClaimOutcome[]>;
  /**
   * One grouped count over `jobs`, outside any lease, for the metrics scrape. With
   * `skipSuspendedOrgs` a suspended org's jobs are left out, except a lease a worker still holds.
   */
  depthByState(filter?: ClaimFilter): Promise<QueueDepth>;
  /**
   * The KEDA trigger's count of due and leased jobs, capped at 100,000. With `skipSuspendedOrgs`
   * a suspended org's due jobs and expired leases are taken off, as no claim takes them, reading
   * no more of them than SUSPENDED_WORK_CAP, so the count can be over (never under) past it; the
   * PostgreSQL trigger's statement is the one without the filter.
   */
  countDueOrLeased(filter?: ClaimFilter): Promise<number>;
  /**
   * Due ready jobs per org for the `topN` orgs with the most, the rest summed (REQ-745). Finds
   * orgs by a loose scan of `jobs_ready_org_run_at_idx` and counts each one's due jobs from the
   * same index, no further than ORG_DUE_CAP per org and ORG_DUE_BUDGET in all. A periodic
   * metrics read, never the claim's. With `skipSuspendedOrgs` a suspended org counts 0 without
   * its jobs being read, so it is left out.
   */
  dueByOrg(topN: number, filter?: ClaimFilter): Promise<DueByOrg>;
  /**
   * Takes the org due read's transaction-scoped advisory lock without waiting; false when another
   * worker's read holds it. Released at commit, so it is held for the read and nothing else.
   */
  tryLockOrgDueRead(): Promise<boolean>;
  /**
   * How many of the scope's jobs are `ready` and due now, counted no further than `cap`
   * (REQ-261): the backlog no worker has taken yet. Walks the partial ready index in `run_at`
   * order and stops at `cap`. With one workspace holding the queue that is at most `cap` entries;
   * another workspace's due jobs are walked past too, which a per-workspace ready index would
   * remove once there are several (D-400). Without a scope it counts every workspace.
   */
  dueReadyUpTo(cap: number): Promise<number>;
  /**
   * Why a due job isn't claimed (REQ-382), read with no locks: its concurrency key's other jobs
   * hold every lease the limit allows, by the keyed claim's recount rule. Null when the job isn't
   * ready and due, has no key, or its key has room; `not_found` when the scope has no such job.
   */
  waitReason(runId: string): Promise<JobWaitReason | null | 'not_found'>;
  /**
   * First statement of every checkpoint: renews the lease, takes the job row lock and clears
   * `last_error`, which stays cleared only if the checkpoint commits.
   */
  fence(lease: Lease): Promise<void>;
  /**
   * Same WHERE as the fence, in its own transaction. With `timeoutMs` the statement and its lock
   * wait give up after that long (SET LOCAL), so one stuck beat can't use up the lease (D-1692).
   */
  heartbeat(lease: Lease, timeoutMs?: number): Promise<void>;
  /** Back to `ready`, due after `delayMs` on the database clock, lease cleared. */
  release(lease: Lease, delayMs: number): Promise<void>;
  /** The poison-run release (SAD 9g): like `release`, and records the error on the job. */
  releaseAfterError(lease: Lease, delayMs: number, message: string): Promise<void>;
  /** The run is terminal: the job is `done` for good. */
  finish(lease: Lease): Promise<void>;
  /** The approval pause: `parked` with its lease cleared; no claim takes it (SAD 9d). */
  park(lease: Lease): Promise<void>;
  /**
   * The api's first statement in decide and cancel: a plain FOR UPDATE, no SKIP LOCKED, so it
   * waits out a claim in progress and then sees the job's real state (SAD 9h).
   */
  lockForUpdate(runId: string): Promise<LockedJob | null>;
  /**
   * Approve: a `parked` job goes `ready` and due now, with `lease_version + 1` so no older claim
   * can write. False when the job isn't parked.
   */
  markReady(runId: string): Promise<boolean>;
  /**
   * Reject and cancel of a job no worker holds (`parked` or `ready`): `done` with
   * `lease_version + 1`, after `lockForUpdate`. False for a leased or done job; a leased run
   * takes the cancel flag path instead (SAD 9h).
   */
  endUnleased(runId: string): Promise<boolean>;
  /**
   * Cancel of a released run with an open `dispatching` row: a `ready` job becomes due now, so
   * the next claim re-sends with the stored key and sees the flag (SAD 9h). False otherwise.
   */
  makeDueNow(runId: string): Promise<boolean>;
}

/**
 * The claim's run check, as a scalar subquery the planner keeps per row (a SubPlan) instead of
 * a join it may reorder. A join let it guess that most due jobs belong to terminal runs and pick
 * a sequential scan of `runs`, or sort every due job, at a few hundred due jobs (D-401). Per row
 * this is one `runs_pkey` lookup, and the probe stops at the first job that passes.
 */
/**
 * Priority as a run_at offset (REQ-265, D-404): a job with `priority_ms` of credit has its run_at
 * that much earlier, so it sorts ahead of older work in the ready index, but it is due only once
 * run_at plus the credit has passed. Every job without credit (all of them unless RELAY_PRIORITY
 * is on) has 0, so this is the plain `run_at <= now()` the index range already applies.
 */
const dueWithCredit = sql<boolean>`run_at + priority_ms * interval '1 millisecond' <= now()`;

const dueWorkCount = z.object({
  count: z
    .union([z.number(), z.string().regex(/^\d+$/)])
    .transform(Number)
    .pipe(z.number().int().nonnegative()),
});

const claimableRun = (features: readonly string[]) => sql<boolean>`(
  SELECT r.status NOT IN ('succeeded', 'failed', 'cancelled')
         AND r.required_features <@ ${features}::text[]
    FROM runs r WHERE r.id = j.run_id)`;

/**
 * Passes over a suspended org's jobs (REQ-780, D-2265): the org ids come from a definer function,
 * once per statement as an InitPlan, so a walked job costs a scan of a short array. Empty when
 * the filter is off, and appended with no whitespace of its own, so the statement text is then
 * byte for byte the one before suspension.
 */
const notSuspended = (column: 'j.org_id' | 'o.org_id', filter: ClaimFilter | undefined) =>
  filter?.skipSuspendedOrgs === true
    ? sql<boolean>`
             AND ${column === 'j.org_id' ? sql`j.org_id` : sql`o.org_id`} <> ALL ((SELECT relay_suspended_org_ids())::text[])`
    : sql``;

/**
 * The fair claim's plan running cap (REQ-744, D-2024): an org at its plan's `running_jobs` live
 * leases is skipped. Sent only in multi mode, so a single-mode statement is the one it was. The
 * caps come through a definer function (migration 0193), read once per claim, as the worker has
 * no grant on the plans.
 */
const planRunningCap = (planCaps: boolean) =>
  planCaps
    ? sql<boolean>`
             AND coalesce(l.n, 0) < coalesce(pc.cap, 'Infinity'::numeric)`
    : sql``;

/** Joins each candidate org to its plan cap, from the caps read once per claim (REQ-744). */
const planCapsJoin = (planCaps: boolean) =>
  planCaps
    ? sql`
            LEFT JOIN caps pc ON pc.org_id = o.org_id`
    : sql``;

/** The plan caps, read once per fair claim with plan caps on (REQ-744). */
const planCapsCte = (planCaps: boolean) =>
  planCaps ? sql`, caps AS MATERIALIZED (SELECT org_id, cap FROM relay_org_running_caps())` : sql``;

/**
 * The multi-mode queue depth's condition (REQ-780, D-2269): a suspended org's jobs are left out,
 * since no claim takes them, except a lease a worker still holds, which is work on a worker.
 */
const countedUnlessSuspended = sql<boolean>`(org_id <> ALL ((SELECT relay_suspended_org_ids())::text[])
          OR (state = 'leased' AND lease_expires_at > now()))`;

/**
 * The multi-mode KEDA due count (REQ-780, D-2269), bounded however deep a suspended backlog is:
 * the trigger's unfiltered scan, capped at `count + suspended`, less the suspended orgs' due jobs
 * (each org from `jobs_ready_org_run_at_idx`) and expired leases, capped at `suspended`, then
 * clamped to `[0, count]`. Exact while that work is within `suspended`; past it, over, never under.
 * Exported for the plan test, which runs it with caps below its backlog.
 */
export const dueOrLeasedLessSuspended = (caps: {
  readonly count: number;
  readonly suspended: number;
}): RawBuilder<{ count: string }> => {
  const count = sql.lit(caps.count);
  const scan = sql.lit(caps.count + caps.suspended);
  const suspended = sql.lit(caps.suspended);
  return sql<{ count: string }>`SELECT GREATEST(LEAST(t.n - s.n, ${count}), 0) AS count
          FROM (SELECT count(*) AS n FROM (SELECT 1 FROM jobs WHERE state = 'leased'
            OR (state = 'ready' AND run_at <= now()
            AND run_at + priority_ms * interval '1 millisecond' <= now())
            LIMIT ${scan}) AS work) t,
          (SELECT count(*) AS n FROM (
            (SELECT 1 FROM unnest((SELECT relay_suspended_org_ids())::text[]) AS o(org_id)
               CROSS JOIN LATERAL (SELECT 1 FROM jobs j
                 WHERE j.state = 'ready' AND j.org_id = o.org_id AND j.run_at <= now()
                   AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()
                 LIMIT ${suspended}) d)
            UNION ALL
            (SELECT 1 FROM jobs j
              WHERE j.state = 'leased' AND j.lease_expires_at <= now()
                AND j.org_id = ANY ((SELECT relay_suspended_org_ids())::text[]))
            LIMIT ${suspended}) AS held) s`;
};

/** The suspended-org check on the org a read is about to count, so its jobs are never read. */
const orgNotSuspended = (org: 'f' | 'nx', filter: ClaimFilter | undefined) =>
  filter?.skipSuspendedOrgs === true
    ? sql`
                  AND ${org === 'f' ? sql`f.org_id` : sql`nx.org_id`} <> ALL ((SELECT relay_suspended_org_ids())::text[])`
    : sql``;

/**
 * The keyed claim's prefilter (REQ-264): every key's leased jobs, counted once per claim from
 * the partial index into one flat jsonb map, read by the probes as an InitPlan, so walking past
 * thousands of a full key's due jobs costs one map lookup each instead of a count each (E-029);
 * a join to the counts let the planner rescan them per walked job. Flat, because `->` on a nested
 * map copies the whole inner object for every walked job, which with 10,000 leased keys cost over
 * half a second per claim. The entry name leads with the workspace id's length, so no workspace
 * and key pair can spell another's. A slot is any leased job of the key, expired or not: renew
 * fences on version and owner, not on expiry, so an expired lease can still come back until
 * someone reclaims it.
 */
const keyLoad = sql`key_load AS (
  SELECT coalesce(jsonb_object_agg(
           length(workspace_id) || ':' || workspace_id || ':' || concurrency_key, n),
           '{}'::jsonb) AS leased
    FROM (SELECT workspace_id, concurrency_key, count(*) AS n
            FROM jobs
           WHERE state = 'leased' AND concurrency_key IS NOT NULL
           GROUP BY workspace_id, concurrency_key) per_key
)`;

/**
 * The recount's rule, against the job's own limit, so the probe never offers a job the recount
 * would refuse: that job would come back as the oldest candidate on every poll and hold up the
 * queue behind it. An expired job is itself one of the key's leases, so it is left out of its
 * count, which lets a full key's expired job be reclaimed, handing its slot over.
 */
/**
 * The throttle prefilter (REQ-266): each open window's starts, one flat jsonb map read once per
 * claim as an InitPlan like key_load. Only open windows are read, through the window_end index,
 * so it holds one entry per key in use. Flat, because `->` on a nested map copies the whole inner
 * object for every walked job: with 10,000 open windows that cost over a second per claim (E-030).
 * The entry name leads with the workspace id's length, so no workspace and key pair can spell
 * another's.
 */
const throttleLoad = sql`throttle_load AS (
  SELECT coalesce(jsonb_object_agg(
           length(workspace_id) || ':' || workspace_id || ':' || period_ms || ':' || throttle_key,
           starts), '{}'::jsonb) AS starts
    FROM throttle_buckets
   WHERE window_end > now() AND window_start <= now()
)`;

/**
 * Against the job's own limit, as the admission counts, so the probe never offers a job whose
 * window the admission would call full, except in a race, which the next poll's map sees.
 */
const throttleHasRoom = sql<boolean>`(j.throttle_key IS NULL
  OR coalesce(((SELECT starts FROM throttle_load)
               ->> (length(j.workspace_id) || ':' || j.workspace_id || ':'
                    || j.throttle_period_ms || ':' || j.throttle_key))::int, 0)
     < j.throttle_limit)`;

/** Windows start on this fixed instant, so every worker cuts the same ones. */
const THROTTLE_EPOCH = '2000-01-01 00:00:00+00';

const keyHasRoom = (self: 'ready' | 'leased') => sql<boolean>`(j.concurrency_key IS NULL
  OR coalesce(((SELECT leased FROM key_load)
               ->> (length(j.workspace_id) || ':' || j.workspace_id || ':' || j.concurrency_key))::bigint, 0)
     - ${self === 'leased' ? sql`1` : sql`0`} < j.concurrency_limit)`;

/**
 * Sets the transaction's workspace to the job's own in the statement that takes the lease or the
 * fence, so every later statement of the checkpoint writes and reads as that tenant (REQ-714) at
 * no extra round trip. Transaction-local: it ends with COMMIT or ROLLBACK.
 */
const SCOPE_TO_JOB = sql<string>`set_config('relay.workspace_id', j.workspace_id, true)`;

export function createJobRepository(
  db: Kysely<Database>,
  /** The api's workspace, for `dueReadyUpTo`; the worker passes none and drains every queue. */
  scope?: WorkspaceScope,
): JobRepository {
  const ws = scope?.workspaceId;
  const leasedUpdate = (lease: Lease) =>
    db
      .updateTable('jobs as j')
      .where('run_id', '=', lease.runId)
      .where('state', '=', 'leased')
      .where('lease_version', '=', String(lease.leaseVersion))
      // The owner too: after a failover that lost commits, another worker can claim the run at
      // the version this one still holds; its process-unique id still tells them apart (D-414).
      .where('lease_owner', '=', lease.owner);

  async function renew(lease: Lease, checkpoint: boolean): Promise<void> {
    const res = await leasedUpdate(lease)
      .set({
        lease_expires_at: sql<Date>`now() + ${lease.leaseMs} * interval '1 millisecond'`,
        updated_at: sql<Date>`now()`,
        ...(checkpoint ? { last_error: null } : {}),
      })
      .returning(SCOPE_TO_JOB.as('workspace_id'))
      .execute();
    requireLeasedRow(res.length, lease);
  }

  /** Moves a just-leased job's run to `running`, in the claim's transaction. */
  async function startRun(
    row: {
      readonly run_id: string;
      readonly lease_version: string;
      readonly reclaimed: boolean;
      readonly last_error: string | null;
      readonly waited_ms: number;
    },
    owner: string,
    leaseMs: number,
  ): Promise<ClaimOutcome> {
    // Same transaction, after the job row lock: jobs, then runs (D-037).
    const run = await db
      .updateTable('runs')
      .set({
        status: 'running',
        started_at: sql<Date>`coalesce(started_at, now())`,
        reclaim_count: sql<number>`reclaim_count + ${row.reclaimed ? 1 : 0}`,
      })
      .where('id', '=', row.run_id)
      // The job row this transaction just leased, so the org costs no extra statement.
      .returning([
        'reclaim_count',
        'workspace_id',
        sql<string | null>`(SELECT j.org_id FROM jobs j WHERE j.run_id = runs.id)`.as('org_id'),
      ])
      .executeTakeFirst();
    if (run === undefined) {
      throw new RepositoryError('unexpected_row', `claimed job ${row.run_id} has no run`);
    }
    return {
      kind: 'claimed',
      lease: {
        runId: row.run_id,
        leaseVersion: toSafeInt(row.lease_version, 'jobs.lease_version'),
        owner,
        leaseMs,
        reclaimed: row.reclaimed,
      },
      reclaimCount: run.reclaim_count,
      lastError: row.last_error,
      waitedMs: row.waited_ms,
      workspaceId: run.workspace_id,
      orgId: run.org_id,
    };
  }

  /**
   * Counts one start into the key's open window (REQ-266, D-1698), or refuses when it is full.
   * T1 and T2 must stay separate statements, T2 sent after T1 returned, as with REQ-264's lock
   * and recount. A refused T2 writes nothing but keeps the bucket row locked until COMMIT.
   */
  async function admitThrottled(
    workspaceId: string,
    key: string,
    limit: number,
    periodMs: number,
  ): Promise<boolean> {
    // T1: a try lock, so admissions of one key never wait on each other while holding a job row.
    const { rows: lock } = await sql<{ locked: boolean }>`
      SELECT pg_try_advisory_xact_lock(
        hashtextextended('relay.throttle:' || ${workspaceId} || ':' || ${key}, 0)
      ) AS locked`.execute(db);
    if (lock[0]?.locked !== true) return false;
    // T2: the window's count goes up only while under the job's own limit.
    const { rows: counted } = await sql<{ starts: number }>`
      INSERT INTO throttle_buckets AS b
             (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
      SELECT ${workspaceId}, ${key}, ${periodMs}::int, w.s,
             w.s + ${periodMs}::int * interval '1 millisecond', 1
        FROM (SELECT date_bin(${periodMs}::int * interval '1 millisecond', now(),
                              ${THROTTLE_EPOCH}::timestamptz) AS s) w
      ON CONFLICT (workspace_id, throttle_key, period_ms, window_start)
      DO UPDATE SET starts = b.starts + 1 WHERE b.starts < ${limit}::int
      RETURNING b.starts`.execute(db);
    if (counted.length === 0) return false;
    // T3: drop a few ended windows of any key, never waiting. The minute's grace assumes a claim
    // transaction lives well under a minute, so none still counts into a window swept here.
    await sql`
      DELETE FROM throttle_buckets
       WHERE ctid = ANY (ARRAY(SELECT ctid FROM throttle_buckets
                                WHERE window_end < now() - interval '1 minute'
                                ORDER BY window_end LIMIT 100
                                  FOR UPDATE SKIP LOCKED))`.execute(db);
    return true;
  }

  async function endLease(
    lease: Lease,
    state: 'ready' | 'done' | 'parked',
    delayMs: number,
    lastError?: string,
  ): Promise<void> {
    const res = await leasedUpdate(lease)
      .set({
        state,
        ...(lastError === undefined ? {} : { last_error: lastError }),
        // A run's priority credit (REQ-265) moves run_at earlier, never when it becomes due.
        run_at: sql<Date>`now() + ${delayMs} * interval '1 millisecond' - priority_ms * interval '1 millisecond'`,
        lease_owner: null,
        lease_expires_at: null,
        updated_at: sql<Date>`now()`,
      })
      .returning(SCOPE_TO_JOB.as('workspace_id'))
      .execute();
    requireLeasedRow(res.length, lease);
  }

  return {
    async enqueue(runId, priorityMs = 0, concurrency, throttle) {
      await db
        .insertInto('jobs')
        .values({
          run_id: runId,
          state: 'ready',
          priority_ms: priorityMs,
          run_at: sql<Date>`now() - ${priorityMs} * interval '1 millisecond'`,
          ...(concurrency === undefined
            ? {}
            : { concurrency_key: concurrency.key, concurrency_limit: concurrency.limit }),
          ...(throttle === undefined
            ? {}
            : {
                throttle_key: throttle.key,
                throttle_limit: throttle.limit,
                throttle_period_ms: throttle.periodMs,
              }),
        })
        .execute();
    },

    async enqueueAtIntake(runId, priorityMs, held, concurrency, throttle) {
      if (ws === undefined) throw new Error('enqueueAtIntake needs a workspace scope');
      await db
        .insertInto('jobs')
        .values({
          run_id: runId,
          workspace_id: ws,
          state: held ? 'parked' : 'ready',
          priority_ms: priorityMs,
          run_at: sql<Date>`now() - ${priorityMs} * interval '1 millisecond'`,
          intake_held_at: held ? sql<Date>`now()` : null,
          ...(concurrency === undefined
            ? {}
            : { concurrency_key: concurrency.key, concurrency_limit: concurrency.limit }),
          ...(throttle === undefined
            ? {}
            : {
                throttle_key: throttle.key,
                throttle_limit: throttle.limit,
                throttle_period_ms: throttle.periodMs,
              }),
        })
        .execute();
    },

    async claimNext(owner, leaseMs, features = [], filter) {
      // Only due jobs of runs that aren't terminal; an expired lease is claimable, so recovery
      // is the normal claim. FOR UPDATE OF j locks the job row only (SAD 9b).
      //
      // Two probes on separate partial indexes (REQ-263, D-401). Reclaim scans due leased jobs
      // and sorts expired candidates by oldest expiry (REQ-644, D-639). If none can be locked,
      // the ready probe walks due jobs in run_at order until it can lock one.
      const feats = [...features];
      const claimed = await sql<{
        run_id: string;
        lease_version: string;
        reclaimed: boolean;
        last_error: string | null;
        waited_ms: number;
      }>`
        WITH expired AS (
          SELECT j.run_id, true AS reclaimed,
                 greatest(0, extract(epoch FROM now() - j.lease_expires_at) * 1000)::float8
                   AS waited_ms
            FROM jobs j
           WHERE j.state = 'leased' AND j.lease_expires_at < now()
             AND j.run_at <= now()
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
           ORDER BY j.lease_expires_at
           LIMIT 1
             FOR UPDATE OF j SKIP LOCKED
        ), ready AS (
          SELECT j.run_id, false AS reclaimed,
                 greatest(0, extract(epoch FROM now() - j.run_at) * 1000 - j.priority_ms)::float8
                   AS waited_ms
            FROM jobs j
           WHERE NOT EXISTS (SELECT 1 FROM expired)
             AND j.state = 'ready' AND j.run_at <= now()
             AND ${dueWithCredit}
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
           ORDER BY j.run_at
           LIMIT 1
             FOR UPDATE OF j SKIP LOCKED
        ), next AS (
          SELECT * FROM expired UNION ALL SELECT * FROM ready
        )
        UPDATE jobs j
           SET state = 'leased',
               lease_owner = ${owner},
               lease_expires_at = now() + ${leaseMs} * interval '1 millisecond',
               lease_version = j.lease_version + 1,
               claims = j.claims + 1,
               updated_at = now()
          FROM next
         WHERE j.run_id = next.run_id
        RETURNING j.run_id, j.lease_version, next.reclaimed, j.last_error, next.waited_ms`.execute(
        db,
      );
      const row = claimed.rows[0];
      if (row === undefined) return null;
      return startRun(row, owner, leaseMs);
    },

    async claimKeyed(owner, leaseMs, features = [], filter) {
      const feats = [...features];
      // S1: claimNext's two probes without the UPDATE, plus the room prefilter.
      const { rows } = await sql<{
        run_id: string;
        reclaimed: boolean;
        waited_ms: number;
        workspace_id: string;
        concurrency_key: string | null;
        concurrency_limit: number | null;
        throttle_key: string | null;
        throttle_limit: number | null;
        throttle_period_ms: number | null;
      }>`
        WITH ${keyLoad}, ${throttleLoad}, expired AS (
          SELECT j.run_id, true AS reclaimed,
                 greatest(0, extract(epoch FROM now() - j.lease_expires_at) * 1000)::float8
                   AS waited_ms,
                 j.workspace_id, j.concurrency_key, j.concurrency_limit,
                 j.throttle_key, j.throttle_limit, j.throttle_period_ms
            FROM jobs j
           WHERE j.state = 'leased' AND j.lease_expires_at < now()
             AND j.run_at <= now()
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
             AND ${keyHasRoom('leased')}
           ORDER BY j.lease_expires_at
           LIMIT 1
             FOR UPDATE OF j SKIP LOCKED
        ), ready AS (
          SELECT j.run_id, false AS reclaimed,
                 greatest(0, extract(epoch FROM now() - j.run_at) * 1000 - j.priority_ms)::float8
                   AS waited_ms,
                 j.workspace_id, j.concurrency_key, j.concurrency_limit,
                 j.throttle_key, j.throttle_limit, j.throttle_period_ms
            FROM jobs j
           WHERE NOT EXISTS (SELECT 1 FROM expired)
             AND j.state = 'ready' AND j.run_at <= now()
             AND ${dueWithCredit}
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
             AND ${keyHasRoom('ready')}
             AND ${throttleHasRoom}
           ORDER BY j.run_at
           LIMIT 1
             FOR UPDATE OF j SKIP LOCKED
        )
        SELECT * FROM expired UNION ALL SELECT * FROM ready`.execute(db);
      const candidate = rows[0];
      if (candidate === undefined) return null;

      const { concurrency_key: key, concurrency_limit: limit } = candidate;
      if (key !== null && limit !== null) {
        // S2: the key's transaction lock, held to COMMIT. A try lock never waits, so claimers of
        // a hot key don't queue here each holding a job row, and it can't be part of a deadlock.
        const { rows: lock } = await sql<{ locked: boolean }>`
          SELECT pg_try_advisory_xact_lock(
            hashtextextended('relay.concurrency:' || ${candidate.workspace_id} || ':' || ${key}, 0)
          ) AS locked`.execute(db);
        if (lock[0]?.locked !== true) return { kind: 'contended' };
        // S3 must stay its own statement, sent after S2 returned: READ COMMITTED takes a new
        // snapshot per statement, and the previous holder's commit is visible before its lock
        // is released, so this count sees its lease. Folded into S2 it would not.
        const { rows: count } = await sql<{ leased: number }>`
          SELECT count(*)::int AS leased FROM jobs
           WHERE workspace_id = ${candidate.workspace_id} AND concurrency_key = ${key}
             AND state = 'leased' AND run_id <> ${candidate.run_id}`.execute(db);
        if ((count[0]?.leased ?? 0) >= limit) return { kind: 'contended' };
      }

      // Nothing is written above, so a refusal so far leaves no trace. The throttle comes last
      // because its count is a write: once it succeeds, the only ways out are the lease or a
      // thrown error, whose rollback takes the count back.
      const { throttle_key: tKey, throttle_limit: tLimit, throttle_period_ms: period } = candidate;
      if (tKey !== null && tLimit !== null && period !== null) {
        if (!(await admitThrottled(candidate.workspace_id, tKey, tLimit, period))) {
          return { kind: 'contended' };
        }
      }

      // S4: the lease, as claimNext's UPDATE writes it, on the row S1 locked. It clears the
      // throttle, which jobs_throttle_check requires of a leased job: any other lease writer must
      // too, so a run's resume, retry or reclaim is never throttled again.
      const { rows: leased } = await sql<{ lease_version: string; last_error: string | null }>`
        UPDATE jobs j
           SET state = 'leased',
               throttle_key = NULL,
               throttle_limit = NULL,
               throttle_period_ms = NULL,
               lease_owner = ${owner},
               lease_expires_at = now() + ${leaseMs} * interval '1 millisecond',
               lease_version = j.lease_version + 1,
               claims = j.claims + 1,
               updated_at = now()
         WHERE j.run_id = ${candidate.run_id}
        RETURNING j.lease_version, j.last_error, ${SCOPE_TO_JOB} AS workspace_id`.execute(db);
      const job = leased[0];
      if (job === undefined) {
        throw new RepositoryError('unexpected_row', `locked job ${candidate.run_id} is gone`);
      }
      return startRun(
        {
          run_id: candidate.run_id,
          lease_version: job.lease_version,
          reclaimed: candidate.reclaimed,
          last_error: job.last_error,
          waited_ms: candidate.waited_ms,
        },
        owner,
        leaseMs,
      );
    },

    async claimFair(owner, leaseMs, orgCap, features = [], filter, planCaps = false) {
      if (orgCap !== null && (!Number.isInteger(orgCap) || orgCap < 1 || orgCap > 2_147_483_647)) {
        throw new RangeError(`orgCap must be a positive integer or null, got ${String(orgCap)}`);
      }
      const feats = [...features];
      // org_ids walks the (org_id, run_at) ready index one org at a time (a loose index scan),
      // so a backlog of one org costs one probe, not a scan. The lateral probe runs in a lazy
      // nested loop over order_by's rows, in the order they were stored, and the outer LIMIT 1
      // stops at the first org that yields a lockable job: only that job row is locked. Don't add
      // an outer ORDER BY: it would run every org's probe first and lock one job in each.
      // The cap counts committed leases, so claimers racing in one org can pass it by a few.
      const claimed = await sql<{
        run_id: string;
        lease_version: string;
        reclaimed: boolean;
        last_error: string | null;
        waited_ms: number;
        org_id: string;
      }>`
        WITH RECURSIVE expired AS (
          SELECT j.run_id, true AS reclaimed,
                 greatest(0, extract(epoch FROM now() - j.lease_expires_at) * 1000)::float8
                   AS waited_ms
            FROM jobs j
           WHERE j.state = 'leased' AND j.lease_expires_at < now()
             AND j.run_at <= now()
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
           ORDER BY j.lease_expires_at
           LIMIT 1
             FOR UPDATE OF j SKIP LOCKED
        ), org_ids(org_id) AS (
          (SELECT org_id FROM jobs WHERE state = 'ready' ORDER BY org_id LIMIT 1)
          UNION ALL
          SELECT (SELECT j.org_id FROM jobs j
                   WHERE j.state = 'ready' AND j.org_id > o.org_id
                   ORDER BY j.org_id LIMIT 1)
            FROM org_ids o WHERE o.org_id IS NOT NULL
        ), live AS MATERIALIZED (
          SELECT org_id, count(*)::int AS n FROM jobs
           WHERE state = 'leased' AND lease_expires_at >= now()
           GROUP BY org_id
        )${planCapsCte(planCaps)}, order_by AS MATERIALIZED (
          SELECT o.org_id
            FROM org_ids o
            LEFT JOIN live l ON l.org_id = o.org_id
            LEFT JOIN org_claim_marks m ON m.org_id = o.org_id${planCapsJoin(planCaps)}
           WHERE o.org_id IS NOT NULL
             AND (${orgCap}::int IS NULL OR coalesce(l.n, 0) < ${orgCap}::int)${notSuspended('o.org_id', filter)}${planRunningCap(planCaps)}
             AND (SELECT min(j.run_at) FROM jobs j
                   WHERE j.state = 'ready' AND j.org_id = o.org_id) <= now()
           ORDER BY coalesce(l.n, 0), m.served_at NULLS FIRST, o.org_id
        ), ready AS (
          SELECT c.run_id, false AS reclaimed, c.waited_ms
            FROM order_by q
           CROSS JOIN LATERAL (
             SELECT j.run_id,
                    greatest(0, extract(epoch FROM now() - j.run_at) * 1000 - j.priority_ms)::float8
                      AS waited_ms
               FROM jobs j
              WHERE j.state = 'ready' AND j.org_id = q.org_id AND j.run_at <= now()
                AND ${dueWithCredit}
                AND ${claimableRun(feats)}
              ORDER BY j.run_at
              LIMIT 1
                FOR UPDATE OF j SKIP LOCKED
           ) c
           WHERE NOT EXISTS (SELECT 1 FROM expired)
           LIMIT 1
        ), next AS (
          SELECT * FROM expired UNION ALL SELECT * FROM ready
        )
        UPDATE jobs j
           SET state = 'leased',
               lease_owner = ${owner},
               lease_expires_at = now() + ${leaseMs} * interval '1 millisecond',
               lease_version = j.lease_version + 1,
               claims = j.claims + 1,
               updated_at = now()
          FROM next
         WHERE j.run_id = next.run_id
        RETURNING j.run_id, j.lease_version, next.reclaimed, j.last_error, next.waited_ms,
                  j.org_id`.execute(db);
      const row = claimed.rows[0];
      if (row === undefined) return null;
      const outcome = await startRun(row, owner, leaseMs);
      // Last, after the run lock. A worker serving the same org right now holds the row and is
      // writing about the same time, so skip it rather than wait.
      await sql`
        UPDATE org_claim_marks m SET served_at = now()
          FROM (SELECT org_id FROM org_claim_marks WHERE org_id = ${row.org_id}
                   FOR UPDATE SKIP LOCKED) s
         WHERE m.org_id = s.org_id`.execute(db);
      return outcome;
    },

    async claimBatch(owner, leaseMs, limit, features = [], filter) {
      const feats = [...features];
      const { rows } = await sql<{
        run_id: string;
        lease_version: string;
        reclaimed: boolean;
        last_error: string | null;
        waited_ms: number;
      }>`
        WITH expired AS (
          SELECT j.run_id, true AS reclaimed, j.lease_expires_at AS claim_order,
                 greatest(0, extract(epoch FROM now() - j.lease_expires_at) * 1000)::float8
                   AS waited_ms
            FROM jobs j
           WHERE j.state = 'leased' AND j.lease_expires_at < now()
             AND j.run_at <= now()
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
           ORDER BY j.lease_expires_at
           LIMIT ${limit}
             FOR UPDATE OF j SKIP LOCKED
        ), ready AS (
          SELECT j.run_id, false AS reclaimed, j.run_at AS claim_order,
                 greatest(0, extract(epoch FROM now() - j.run_at) * 1000 - j.priority_ms)::float8
                   AS waited_ms
            FROM jobs j
           WHERE j.state = 'ready' AND j.run_at <= now()
             AND ${dueWithCredit}
             AND ${claimableRun(feats)}${notSuspended('j.org_id', filter)}
           ORDER BY j.run_at
           LIMIT (${limit} - (SELECT count(*) FROM expired))
             FOR UPDATE OF j SKIP LOCKED
        ), next AS (
          SELECT * FROM expired UNION ALL SELECT * FROM ready
        ), claimed AS (
          UPDATE jobs j
             SET state = 'leased',
                 lease_owner = ${owner},
                 lease_expires_at = now() + ${leaseMs} * interval '1 millisecond',
                 lease_version = j.lease_version + 1,
                 claims = j.claims + 1,
                 updated_at = now()
            FROM next
           WHERE j.run_id = next.run_id
          RETURNING j.run_id, j.lease_version, next.reclaimed, j.last_error,
                    next.waited_ms, next.claim_order
        )
        SELECT run_id, lease_version, reclaimed, last_error, waited_ms
          FROM claimed ORDER BY reclaimed DESC, claim_order`.execute(db);
      if (rows.length === 0) return [];

      // D-037: all job locks precede run locks, whose order must be independent of claim priority.
      const runIds = rows.map((row) => row.run_id);
      const reclaims = rows.map((row) => row.reclaimed);
      const { rows: runs } = await sql<{
        id: string;
        reclaim_count: number;
        workspace_id: string;
        org_id: string | null;
      }>`
        UPDATE runs r
           SET status = 'running',
               started_at = coalesce(r.started_at, now()),
               reclaim_count = r.reclaim_count + locked.reclaimed::integer
          FROM (
            SELECT r.id, batch.reclaimed
              FROM unnest(${runIds}::text[], ${reclaims}::boolean[]) AS batch(id, reclaimed)
              JOIN runs r ON r.id = batch.id
             ORDER BY r.id
               FOR NO KEY UPDATE OF r
          ) AS locked
         WHERE r.id = locked.id
        RETURNING r.id, r.reclaim_count, r.workspace_id,
                  (SELECT j.org_id FROM jobs j WHERE j.run_id = r.id) AS org_id`.execute(db);
      const started = new Map(runs.map((run) => [run.id, run]));
      return rows.map((row) => {
        const run = started.get(row.run_id);
        if (run === undefined) {
          throw new RepositoryError('unexpected_row', `claimed job ${row.run_id} has no run`);
        }
        return {
          kind: 'claimed',
          lease: {
            runId: row.run_id,
            leaseVersion: toSafeInt(row.lease_version, 'jobs.lease_version'),
            owner,
            leaseMs,
            reclaimed: row.reclaimed,
          },
          reclaimCount: run.reclaim_count,
          lastError: row.last_error,
          waitedMs: row.waited_ms,
          workspaceId: run.workspace_id,
          orgId: run.org_id,
        };
      });
    },

    async depthByState(filter) {
      const rows = await db
        .selectFrom('jobs')
        .select(['state', (eb) => eb.fn.countAll<string>().as('n')])
        .where('state', 'in', ['ready', 'leased', 'parked'])
        .$if(filter?.skipSuspendedOrgs === true, (q) => q.where(countedUnlessSuspended))
        .groupBy('state')
        .execute();
      const depth = { ready: 0, leased: 0, parked: 0 };
      for (const row of rows) {
        if (row.state !== 'done') depth[row.state] = toSafeInt(row.n, 'count(jobs)');
      }
      return depth;
    },
    async countDueOrLeased(filter) {
      if (filter?.skipSuspendedOrgs === true) {
        // The count the Prometheus trigger scales on, less what no multi-mode claim takes
        // (REQ-780, D-2269). Not the PostgreSQL trigger's statement, which stays the one below.
        const { rows } = await dueOrLeasedLessSuspended({
          count: 100_000,
          suspended: SUSPENDED_WORK_CAP,
        }).execute(db);
        return dueWorkCount.parse(rows[0]).count;
      }
      // Keep this statement in sync with the PostgreSQL trigger in keda.yaml.
      const { rows } = await sql`SELECT count(*) FROM (SELECT 1 FROM jobs WHERE state = 'leased'
        OR (state = 'ready' AND run_at <= now()
        AND run_at + priority_ms * interval '1 millisecond' <= now())
        LIMIT 100000) AS work`.execute(db);
      return dueWorkCount.parse(rows[0]).count;
    },
    async dueByOrg(topN, filter) {
      if (!Number.isInteger(topN) || topN < 1) {
        throw new RangeError(`topN must be a positive integer, got ${String(topN)}`);
      }
      // walk steps through the ready org index one org at a time, as the fair claim does, and
      // counts each org's due jobs no further than the cap or what is left of the budget, so the
      // read visits about ORG_DUE_BUDGET entries at most however many orgs are flooded. Ranked in
      // SQL so only topN rows and the summed rest come back, whatever the number of orgs.
      const cap = sql.lit(ORG_DUE_CAP);
      const budget = sql.lit(ORG_DUE_BUDGET);
      const { rows } = await sql<{
        org_id: string | null;
        n: string | number | null;
        partial: boolean;
      }>`
        WITH RECURSIVE walk(org_id, n, spent) AS (
          (SELECT f.org_id, c.n, c.n + 1
             FROM (SELECT org_id FROM jobs WHERE state = 'ready' ORDER BY org_id LIMIT 1) f
             CROSS JOIN LATERAL (SELECT count(*) AS n FROM (
               SELECT 1 FROM jobs j
                WHERE j.state = 'ready' AND j.org_id = f.org_id AND j.run_at <= now()
                  AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()${orgNotSuspended('f', filter)}
                LIMIT LEAST(${cap}, ${budget} - 1)) d) c)
          UNION ALL
          SELECT nx.org_id, c.n, w.spent + c.n + 1
            FROM walk w
            CROSS JOIN LATERAL (SELECT j.org_id FROM jobs j
                                 WHERE j.state = 'ready' AND j.org_id > w.org_id
                                 ORDER BY j.org_id LIMIT 1) nx
            CROSS JOIN LATERAL (SELECT count(*) AS n FROM (
              SELECT 1 FROM jobs j
               WHERE j.state = 'ready' AND j.org_id = nx.org_id AND j.run_at <= now()
                 AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()${orgNotSuspended('nx', filter)}
               LIMIT LEAST(${cap}, ${budget} - w.spent - 1)) d) c
           WHERE w.spent < ${budget}
        ), ranked AS (
          SELECT org_id, n, row_number() OVER (ORDER BY n DESC, org_id) AS rank
            FROM walk WHERE n > 0
        ), used AS (
          SELECT coalesce(max(spent), 0) >= ${budget} AS partial FROM walk
        )
        SELECT r.org_id, r.n, u.partial
          FROM used u LEFT JOIN (
            SELECT CASE WHEN rank <= ${topN} THEN org_id END AS org_id, sum(n) AS n
              FROM ranked GROUP BY 1) r ON true`.execute(db);
      const top: { orgId: string; due: number }[] = [];
      let other = 0;
      let partial = false;
      for (const row of rows) {
        partial = row.partial;
        if (row.n === null) continue;
        const n = toSafeInt(row.n, 'count(jobs)');
        if (row.org_id === null) other = n;
        else top.push({ orgId: row.org_id, due: n });
      }
      top.sort((a, b) => b.due - a.due || (a.orgId < b.orgId ? -1 : 1));
      return { top, other, partial };
    },
    async tryLockOrgDueRead() {
      const { rows } = await sql<{
        ok: boolean;
      }>`SELECT pg_try_advisory_xact_lock(${ORG_DUE_LOCK}) AS ok`.execute(db);
      return rows[0]?.ok === true;
    },
    async dueReadyUpTo(cap) {
      const row = await db
        .selectFrom((qb) =>
          qb
            .selectFrom('jobs')
            // A literal, so the planner matches the partial index on a generic plan too.
            .select(sql<number>`1`.as('one'))
            .where(sql<boolean>`state = 'ready'`)
            .where('run_at', '<=', sql<Date>`now()`)
            .where(dueWithCredit)
            .$if(ws !== undefined, (q) => q.where('workspace_id', '=', ws ?? ''))
            .limit(cap)
            .as('due'),
        )
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow();
      return toSafeInt(row.n, 'count(due ready jobs)');
    },
    async waitReason(runId) {
      // The job by its key, then the key's leases through jobs_concurrency_leased_idx; both
      // plain reads, so a run page never waits on a claim.
      const job = await db
        .selectFrom('jobs')
        .select([
          'concurrency_key',
          'concurrency_limit',
          'workspace_id',
          sql<boolean>`state = 'ready' AND ${dueWithCredit}`.as('due'),
        ])
        .where('run_id', '=', runId)
        .$if(ws !== undefined, (q) => q.where('workspace_id', '=', ws ?? ''))
        .executeTakeFirst();
      if (job === undefined) return 'not_found';
      const { concurrency_key: key, concurrency_limit: limit } = job;
      if (!job.due || key === null || limit === null) return null;
      const row = await db
        .selectFrom('jobs')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', job.workspace_id)
        .where('concurrency_key', '=', key)
        .where(sql<boolean>`state = 'leased'`)
        .where('run_id', '<>', runId)
        .executeTakeFirstOrThrow();
      const leased = toSafeInt(row.n, 'count(leased keyed jobs)');
      return leased >= limit ? { kind: 'concurrency_key', key, limit, leased } : null;
    },
    fence: (lease) => renew(lease, true),
    async heartbeat(lease, timeoutMs) {
      if (timeoutMs !== undefined) {
        const ms = String(Math.max(1, Math.floor(timeoutMs)));
        await sql`SELECT set_config('statement_timeout', ${ms}, true),
                         set_config('lock_timeout', ${ms}, true)`.execute(db);
      }
      await renew(lease, false);
    },
    release: (lease, delayMs) => endLease(lease, 'ready', delayMs),
    releaseAfterError: (lease, delayMs, message) => endLease(lease, 'ready', delayMs, message),
    finish: (lease) => endLease(lease, 'done', 0),
    park: (lease) => endLease(lease, 'parked', 0),

    async lockForUpdate(runId) {
      const row = await db
        .selectFrom('jobs')
        .select(['state', 'lease_version', 'run_at'])
        .where('run_id', '=', runId)
        .$if(ws !== undefined, (qb) => qb.where('workspace_id', '=', ws ?? ''))
        .forUpdate()
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            state: row.state,
            leaseVersion: toSafeInt(row.lease_version, 'jobs.lease_version'),
            runAt: row.run_at,
          };
    },

    async markReady(runId) {
      const res = await db
        .updateTable('jobs')
        .set({
          state: 'ready',
          run_at: sql<Date>`now() - priority_ms * interval '1 millisecond'`,
          lease_version: sql<string>`lease_version + 1`,
          updated_at: sql<Date>`now()`,
        })
        .where('run_id', '=', runId)
        .where('state', '=', 'parked')
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async endUnleased(runId) {
      const res = await db
        .updateTable('jobs')
        .set({
          state: 'done',
          lease_version: sql<string>`lease_version + 1`,
          updated_at: sql<Date>`now()`,
        })
        .where('run_id', '=', runId)
        .where('state', 'in', ['parked', 'ready'])
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async makeDueNow(runId) {
      const res = await db
        .updateTable('jobs')
        .set({
          run_at: sql<Date>`now() - priority_ms * interval '1 millisecond'`,
          updated_at: sql<Date>`now()`,
        })
        .where('run_id', '=', runId)
        .where('state', '=', 'ready')
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },
  };
}
