import { sql, type ExpressionBuilder, type Kysely, type Selectable } from 'kysely';
import { LeaseLostError, type Lease } from '@relay/engine';
import type { Database, WaitpointStatusColumn, WaitpointsTable } from '../schema/tables.js';
import { leaseHeld, toSafeInt } from './lease-guard.js';
import type { WorkspaceScope } from './tenancy.js';

export type WaitpointStatus = WaitpointStatusColumn;

export interface Waitpoint {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  /** The wait_event step this waitpoint is bound to. */
  readonly stepSeq: number;
  readonly event: string;
  readonly key: string;
  readonly status: WaitpointStatus;
  readonly payload: unknown;
  readonly deadlineAt: Date;
  readonly settledAt: Date | null;
  readonly createdAt: Date;
  /** `child_run` for a call_workflow step (REQ-285); deliveries reach `event` rows only. */
  readonly kind: 'event' | 'child_run';
}

export interface NewWaitpoint {
  readonly id: string;
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly event: string;
  readonly key: string;
  /** The deadline is now() + timeoutMs on the database clock, the same instant the job is due. */
  readonly timeoutMs: number;
  /** A call_workflow step's request: the row is a `child_run` one (REQ-285). */
  readonly child?: { readonly workflowId: string; readonly input: object };
}

/** A waitpoint as the worker reads it after its settle; `msLeft` is 0 once the deadline passed. */
export interface SettledWaitpoint {
  readonly waitpoint: Waitpoint;
  readonly msLeft: number;
}

export type CompleteOutcome =
  | { readonly kind: 'received'; readonly waitpoint: Waitpoint }
  /** Not pending under that id: 409 when it exists, 404 when it doesn't. */
  | { readonly kind: 'not_pending'; readonly exists: boolean };

/**
 * The writers of `waitpoints` (REQ-284, D-1190): the worker inserts `pending` under its lease and
 * moves it to `timed_out` past its deadline, or `closed` when its run is cancelled; delivery moves
 * it to `received` before the deadline; the api's cancel moves it to `closed`. Every move is a
 * conditional UPDATE from `pending`. Callers outside the worker lock the job row first (lock order
 * jobs, approvals, waitpoints, runs).
 */
export interface WaitpointRepository {
  /** In the park checkpoint, after the step's `waiting` row; fenced like every leased write. */
  insertPending(lease: Lease, waitpoint: NewWaitpoint): Promise<void>;
  /**
   * The worker's resume read: times the waitpoint out if it is still pending past its deadline,
   * then returns it. Fenced, so a lost lease writes nothing.
   */
  settle(lease: Lease, stepSeq: number): Promise<SettledWaitpoint | null>;
  /** The worker's cancel at a checkpoint: any pending waitpoint of the leased run is closed. */
  closeOpen(lease: Lease): Promise<number>;
  /** The api's cancel of a parked run, after it locked the job row. */
  closePending(runId: string): Promise<number>;
  /** A plain read for delivery: the runs with a pending, unexpired waitpoint for this event and key, oldest first. */
  pendingRunIds(event: string, key: string, limit: number): Promise<readonly string[]>;
  /** A plain read, so a completion by id can lock the job row before it touches waitpoints. */
  findRunId(id: string): Promise<string | null>;
  /** Delivery to one run, after its job row is locked: one row means this call delivered it. */
  receiveForRun(
    runId: string,
    event: string,
    key: string,
    payload: unknown,
  ): Promise<Waitpoint | null>;
  /** Completion of one waitpoint by id, after its job row is locked. */
  completeById(id: string, payload: unknown): Promise<CompleteOutcome>;
  /**
   * A child run's end, delivered to its parent's call_workflow waitpoint after the parent's job
   * row is locked (REQ-285). Null when the parent no longer waits: it timed out, ended or was
   * already told.
   */
  receiveChildResult(
    parentRunId: string,
    stepSeq: number,
    payload: unknown,
  ): Promise<Waitpoint | null>;
  /**
   * Locks a parent step's `child_run` waitpoint while it still waits (pending, before its
   * deadline), for the child-run router to start or refuse its child (REQ-285, D-1652). Call
   * after `jobs.lockForUpdate` on the parent. Null when it no longer waits.
   */
  lockWaitingChild(
    parentRunId: string,
    stepSeq: number,
  ): Promise<{ readonly nodeId: string; readonly request: unknown } | null>;
  get(id: string): Promise<Waitpoint | null>;
  /** The trace's waitpoints by step_seq (api read, no lock). */
  listForRun(runId: string): Promise<readonly Waitpoint[]>;
}

type Row = Selectable<WaitpointsTable>;

const COLUMNS = [
  'id',
  'run_id',
  'node_id',
  'step_seq',
  'event_name',
  'match_key',
  'status',
  'payload',
  'deadline_at',
  'settled_at',
  'created_at',
  'kind',
] as const;

function toWaitpoint(row: Pick<Row, (typeof COLUMNS)[number]>): Waitpoint {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    stepSeq: row.step_seq,
    event: row.event_name,
    key: row.match_key,
    status: row.status,
    payload: row.payload,
    deadlineAt: row.deadline_at,
    settledAt: row.settled_at,
    createdAt: row.created_at,
    kind: row.kind,
  };
}

const toJson = (v: unknown): string => JSON.stringify(v ?? null);

/**
 * Deliverable: before its deadline on the wall clock (a delivery that waited on the job lock past
 * the deadline loses to the timeout), and its run still running, so a run that ended any other
 * way never takes an event.
 */
const openForDelivery = sql<boolean>`deadline_at > clock_timestamp()
  AND EXISTS (SELECT 1 FROM runs r WHERE r.id = waitpoints.run_id AND r.status = 'running')`;

/**
 * With a scope, the api's reads and deliveries see only that workspace's waitpoints (REQ-210).
 * The worker's writes go by run id under its lease.
 */
export function createWaitpointRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): WaitpointRepository {
  const ws = scope?.workspaceId;
  const inWorkspace = (eb: ExpressionBuilder<Database, 'waitpoints'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);

  async function byId(id: string): Promise<Waitpoint | null> {
    const row = await db
      .selectFrom('waitpoints')
      .select(COLUMNS)
      .where('id', '=', id)
      .where(inWorkspace)
      .executeTakeFirst();
    return row === undefined ? null : toWaitpoint(row);
  }

  return {
    async insertPending(lease, w) {
      // The workspace comes from the run row, so the composite key to runs always holds.
      const row = await db
        .insertInto('waitpoints')
        .columns([
          'id',
          'run_id',
          'workspace_id',
          'node_id',
          'step_seq',
          'event_name',
          'match_key',
          'deadline_at',
          'kind',
          'request',
        ])
        .expression(
          db
            .selectFrom('runs')
            .select([
              sql<string>`${w.id}`.as('id'),
              'runs.id as run_id',
              'runs.workspace_id as workspace_id',
              sql<string>`${w.nodeId}`.as('node_id'),
              sql<number>`${w.stepSeq}::integer`.as('step_seq'),
              sql<string>`${w.event}`.as('event_name'),
              sql<string>`${w.key}`.as('match_key'),
              sql<Date>`now() + ${w.timeoutMs} * interval '1 millisecond'`.as('deadline_at'),
              sql<'event' | 'child_run'>`${w.child === undefined ? 'event' : 'child_run'}`.as(
                'kind',
              ),
              sql<string | null>`${
                w.child === undefined
                  ? null
                  : JSON.stringify({ workflow_id: w.child.workflowId, input: w.child.input })
              }::jsonb`.as('request'),
            ])
            .where('runs.id', '=', lease.runId)
            .where(leaseHeld(lease)),
        )
        .returning('id')
        .executeTakeFirst();
      if (row === undefined) throw new LeaseLostError(lease.runId, lease.leaseVersion);
    },

    async settle(lease, stepSeq) {
      await db
        .updateTable('waitpoints')
        .set({ status: 'timed_out', settled_at: sql<Date>`now()` })
        .where('run_id', '=', lease.runId)
        .where('step_seq', '=', stepSeq)
        .where('status', '=', 'pending')
        .where(sql<boolean>`deadline_at <= now()`)
        .where(leaseHeld(lease))
        .execute();
      const row = await db
        .selectFrom('waitpoints')
        .select([
          ...COLUMNS,
          sql<string>`greatest(0, ceil(extract(epoch FROM deadline_at - now()) * 1000))::bigint`.as(
            'ms_left',
          ),
          sql<boolean>`${leaseHeld(lease)}`.as('held'),
        ])
        .where('run_id', '=', lease.runId)
        .where('step_seq', '=', stepSeq)
        .executeTakeFirst();
      if (row !== undefined && !row.held) throw new LeaseLostError(lease.runId, lease.leaseVersion);
      return row === undefined
        ? null
        : { waitpoint: toWaitpoint(row), msLeft: toSafeInt(row.ms_left, 'waitpoints.ms_left') };
    },

    async closeOpen(lease) {
      const res = await db
        .updateTable('waitpoints')
        .set({ status: 'closed', settled_at: sql<Date>`now()` })
        .where('run_id', '=', lease.runId)
        .where('status', '=', 'pending')
        .where(leaseHeld(lease))
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },

    async closePending(runId) {
      const res = await db
        .updateTable('waitpoints')
        .set({ status: 'closed', settled_at: sql<Date>`now()` })
        .where('run_id', '=', runId)
        .where(inWorkspace)
        .where('status', '=', 'pending')
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },

    async pendingRunIds(event, key, limit) {
      const rows = await db
        .selectFrom('waitpoints')
        .select('run_id')
        .where(inWorkspace)
        .where('kind', '=', 'event')
        .where('event_name', '=', event)
        .where('match_key', '=', key)
        .where('status', '=', 'pending')
        .where(openForDelivery)
        .orderBy('created_at')
        .orderBy('run_id')
        .limit(limit)
        .execute();
      return rows.map((r) => r.run_id);
    },

    async findRunId(id) {
      const row = await db
        .selectFrom('waitpoints')
        .select('run_id')
        .where('id', '=', id)
        .where(inWorkspace)
        .executeTakeFirst();
      return row?.run_id ?? null;
    },

    async receiveForRun(runId, event, key, payload) {
      // Past its deadline a waitpoint belongs to the timeout, even before the worker settles it.
      const row = await db
        .updateTable('waitpoints')
        .set({ status: 'received', payload: toJson(payload), settled_at: sql<Date>`now()` })
        .where('run_id', '=', runId)
        .where(inWorkspace)
        .where('kind', '=', 'event')
        .where('event_name', '=', event)
        .where('match_key', '=', key)
        .where('status', '=', 'pending')
        .where(openForDelivery)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : toWaitpoint(row);
    },

    async completeById(id, payload) {
      const row = await db
        .updateTable('waitpoints')
        .set({ status: 'received', payload: toJson(payload), settled_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where(inWorkspace)
        // A child's result comes only from the child's end, never from a person or a sender.
        .where('kind', '=', 'event')
        .where('status', '=', 'pending')
        .where(openForDelivery)
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return { kind: 'received', waitpoint: toWaitpoint(row) };
      return { kind: 'not_pending', exists: (await byId(id)) !== null };
    },

    async receiveChildResult(parentRunId, stepSeq, payload) {
      const row = await db
        .updateTable('waitpoints')
        .set({ status: 'received', payload: toJson(payload), settled_at: sql<Date>`now()` })
        .where('run_id', '=', parentRunId)
        .where(inWorkspace)
        .where('step_seq', '=', stepSeq)
        .where('kind', '=', 'child_run')
        .where('status', '=', 'pending')
        .where(openForDelivery)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : toWaitpoint(row);
    },

    async lockWaitingChild(parentRunId, stepSeq) {
      const row = await db
        .selectFrom('waitpoints')
        .select(['node_id', 'request'])
        .where('run_id', '=', parentRunId)
        .where(inWorkspace)
        .where('step_seq', '=', stepSeq)
        .where('kind', '=', 'child_run')
        .where('status', '=', 'pending')
        .where('deadline_at', '>', sql<Date>`now()`)
        .forUpdate()
        .executeTakeFirst();
      return row === undefined ? null : { nodeId: row.node_id, request: row.request };
    },

    get: byId,

    async listForRun(runId) {
      const rows = await db
        .selectFrom('waitpoints')
        .select(COLUMNS)
        .where('run_id', '=', runId)
        .where(inWorkspace)
        .orderBy('step_seq')
        .execute();
      return rows.map(toWaitpoint);
    },
  };
}
