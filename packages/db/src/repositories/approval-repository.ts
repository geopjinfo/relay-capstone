import { sql, type Kysely, type Selectable } from 'kysely';
import { LeaseLostError, type Lease } from '@relay/engine';
import type { ApprovalStatusColumn, ApprovalsTable, Database } from '../schema/tables.js';
import { leaseHeld } from './lease-guard.js';

export type ApprovalStatus = ApprovalStatusColumn;
export type Decision = 'approved' | 'rejected';

export interface Approval {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  /** The gate step this approval is bound to (D-021). */
  readonly stepSeq: number;
  readonly message: string;
  readonly status: ApprovalStatus;
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly createdAt: Date;
}

export interface NewApproval {
  readonly id: string;
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly message: string;
}

export type DecideOutcome =
  | { readonly kind: 'decided'; readonly approval: Approval }
  /** Nothing pending under that id: 409 when it exists, 404 when it doesn't. */
  | { readonly kind: 'not_pending'; readonly exists: boolean };

/** What the gate needs from the latest approval before a sensitive step. */
export interface GateApproval {
  readonly id: string;
  /** Returned so the engine can refuse a row from another run (D-081). */
  readonly runId: string;
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly status: ApprovalStatus;
}

/**
 * The three writers of `approvals` (D-020): the worker inserts `pending` under its lease, the
 * decision API moves `pending` to `approved` or `rejected`, cancel moves `pending` to `closed`.
 * Callers outside the worker take `jobs.lockForUpdate` first (lock order jobs, approvals, runs).
 */
export interface ApprovalRepository {
  /** In the pause checkpoint, after the gate step's `waiting` row; fenced like every leased write. */
  insertPending(lease: Lease, approval: NewApproval): Promise<void>;
  get(id: string): Promise<Approval | null>;
  /** A plain read, so the decision can lock the job row before it touches approvals. */
  findRunId(id: string): Promise<string | null>;
  /** The conditional decision: one row means this call decided it (SAD 9d). */
  decidePending(id: string, decision: Decision, decidedBy: string): Promise<DecideOutcome>;
  /** Cancel of a `waiting_approval` run; returns how many rows it closed. */
  closePending(runId: string): Promise<number>;
  /** The most recent gate this run passed before `stepSeq`, or null (D-021). */
  latestGateBefore(runId: string, stepSeq: number): Promise<GateApproval | null>;
}

const COLUMNS = [
  'id',
  'run_id',
  'node_id',
  'step_seq',
  'message',
  'status',
  'decided_by',
  'decided_at',
  'created_at',
] as const;

function toApproval(row: Pick<Selectable<ApprovalsTable>, (typeof COLUMNS)[number]>): Approval {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    stepSeq: row.step_seq,
    message: row.message,
    status: row.status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
  };
}

export function createApprovalRepository(db: Kysely<Database>): ApprovalRepository {
  return {
    async insertPending(lease, approval) {
      const row = await db
        .insertInto('approvals')
        .columns(['id', 'run_id', 'node_id', 'step_seq', 'message', 'status'])
        .expression(
          db
            .selectNoFrom([
              sql<string>`${approval.id}`.as('id'),
              sql<string>`${lease.runId}`.as('run_id'),
              sql<string>`${approval.nodeId}`.as('node_id'),
              sql<number>`${approval.stepSeq}::integer`.as('step_seq'),
              sql<string>`${approval.message}`.as('message'),
              sql<ApprovalStatus>`'pending'`.as('status'),
            ])
            .where(leaseHeld(lease)),
        )
        .returning('id')
        .executeTakeFirst();
      if (row === undefined) throw new LeaseLostError(lease.runId, lease.leaseVersion);
    },

    async get(id) {
      const row = await db
        .selectFrom('approvals')
        .select(COLUMNS)
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : toApproval(row);
    },

    async findRunId(id) {
      const row = await db
        .selectFrom('approvals')
        .select('run_id')
        .where('id', '=', id)
        .executeTakeFirst();
      return row?.run_id ?? null;
    },

    async decidePending(id, decision, decidedBy) {
      const row = await db
        .updateTable('approvals')
        .set({ status: decision, decided_by: decidedBy, decided_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('status', '=', 'pending')
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return { kind: 'decided', approval: toApproval(row) };
      const found = await db
        .selectFrom('approvals')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      return { kind: 'not_pending', exists: found !== undefined };
    },

    async closePending(runId) {
      const res = await db
        .updateTable('approvals')
        .set({ status: 'closed' })
        .where('run_id', '=', runId)
        .where('status', '=', 'pending')
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },

    async latestGateBefore(runId, stepSeq) {
      // Served by the UNIQUE (run_id, step_seq) index.
      const row = await db
        .selectFrom('approvals')
        .select(['id', 'run_id', 'node_id', 'step_seq', 'status'])
        .where('run_id', '=', runId)
        .where('step_seq', '<', stepSeq)
        .orderBy('step_seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            id: row.id,
            runId: row.run_id,
            nodeId: row.node_id,
            stepSeq: row.step_seq,
            status: row.status,
          };
    },
  };
}
