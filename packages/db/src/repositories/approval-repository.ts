import { sql, type ExpressionBuilder, type Kysely, type Selectable } from 'kysely';
import { DomainError, LeaseLostError, type Lease } from '@relay/engine';
import type {
  ApprovalStatusColumn,
  ApprovalsTable,
  Database,
  DecidedViaColumn,
  WorkspaceRoleColumn,
} from '../schema/tables.js';
import { leaseHeld } from './lease-guard.js';
import { withWorkspace } from '../datasource/workspace-session.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';
import { createdKey, emitKey, toPageKey, type PageKey } from './page-key.js';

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
  /** How it was decided (REQ-214); null while pending and on rows decided before 0013. */
  readonly decidedVia: DecidedVia | null;
  readonly decidedByUserId: string | null;
  readonly decidedRole: WorkspaceRoleColumn | null;
  readonly comment: string | null;
}

export type DecidedVia = DecidedViaColumn;

/**
 * Who decides (REQ-214). `by` fills `decided_by`, the v1 column the engine reads; the rest says
 * how. A plain string is a v1-style decider with no identity: it is recorded as `demo_token`.
 */
export interface Decider {
  readonly by: string;
  /** Null for the system itself, such as an expiry (REQ-287): no token, key or person decided. */
  readonly via: DecidedVia | null;
  readonly userId?: string;
  readonly role?: WorkspaceRoleColumn;
  readonly comment?: string;
}

/** An approval as the api lists it: with its run's workflow id (one join, no N+1). */
export interface ListedApproval extends Approval {
  readonly workflowId: string;
}

/** The api's list cap: pending lists are short, and history beyond this is the runs view's job. */
export const APPROVAL_LIST_LIMIT = 200;

/** The most rows one approvals page holds (REQ-225). */
export const APPROVAL_PAGE_MAX = 200;

const APPROVAL_ID = /^apr_[A-Za-z0-9_-]{1,64}$/;

/** A decoded approvals cursor's parts, or null when they aren't a key this list emits. */
export const toApprovalPageKey = (createdAt: string, id: string): PageKey | null =>
  toPageKey(createdAt, id, APPROVAL_ID);

export interface ApprovalPageQuery {
  readonly status?: ApprovalStatus;
  /** 1 to APPROVAL_PAGE_MAX. */
  readonly limit: number;
  /** The previous page's `next`, from a page with the same status. */
  readonly after?: PageKey;
}

export interface ApprovalPage {
  readonly approvals: readonly ListedApproval[];
  /** Null on the last page. */
  readonly next: PageKey | null;
}

/** The decisions log's filters (REQ-371): every one is optional and they combine with AND. */
export interface DecisionLogFilter {
  /** Matches `decided_by` or `decided_by_user_id` exactly. */
  readonly decider?: string;
  readonly workflowId?: string;
  readonly outcome?: Decision;
  /** Decided at or after. */
  readonly from?: Date;
  /** Decided before. */
  readonly to?: Date;
}

export interface DecisionLogPage {
  readonly decisions: readonly ListedApproval[];
  /** Null on the last page; `createdAt` holds the decision time. */
  readonly next: PageKey | null;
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

/** A pending gate as an emailed approval link names it (REQ-464). */
export interface PendingGate {
  readonly stepSeq: number;
  readonly openedAt: Date;
}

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
  /** At most APPROVAL_LIST_LIMIT, optionally one status: pending oldest first, else newest first. */
  list(status?: ApprovalStatus): Promise<readonly ListedApproval[]>;
  /** One approval with its run's workflow id, or null (REQ-227). */
  getListed(id: string): Promise<ListedApproval | null>;
  /** `list` keyset paged on (created_at, id) in the same order, with no cap past the page. */
  listPage(query: ApprovalPageQuery): Promise<ApprovalPage>;
  /**
   * Decided approvals, newest decision first, keyset paged on (decided_at, id) (REQ-371). At
   * most `limit` rows; `after` is the previous page's `next`.
   */
  listDecisions(
    filter: DecisionLogFilter,
    limit: number,
    after?: PageKey,
  ): Promise<DecisionLogPage>;
  /** How many approvals are pending, for `relay_approvals_pending` (no lock, partial index). */
  countPending(): Promise<number>;
  /** The trace's approval ids by gate step_seq (api read, no lock). */
  listForRun(runId: string): Promise<readonly Approval[]>;
  /** A plain read, so the decision can lock the job row before it touches approvals. */
  findRunId(id: string): Promise<string | null>;
  /**
   * The id of the run's pending approval at `nodeId`, or null (REQ-461). A plain read like
   * `findRunId`: the decision that follows rechecks it is still pending under the job lock.
   */
  pendingAt(runId: string, nodeId: string): Promise<string | null>;
  /**
   * That pending approval's gate step_seq and when it opened, for a link that must name the gate
   * and expire at the same moment however often the email is retried (REQ-464).
   */
  pendingGateAt(runId: string, nodeId: string): Promise<PendingGate | null>;
  /** The conditional decision: one row means this call decided it (SAD 9d). */
  decidePending(id: string, decision: Decision, decider: string | Decider): Promise<DecideOutcome>;
  /** Cancel of a `waiting_approval` run; returns how many rows it closed. */
  closePending(runId: string): Promise<number>;
  /**
   * The most recent gate this run passed before `stepSeq`, or null (D-021). Only an `approval`
   * node's row is a gate: a guarded ai step's approval never opens a sensitive step (D-1197).
   */
  latestGateBefore(runId: string, stepSeq: number): Promise<GateApproval | null>;
  /** The approval bound to exactly this step, whatever its node type, or null (REQ-499). */
  atStep(runId: string, stepSeq: number): Promise<GateApproval | null>;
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
  'decided_via',
  'decided_by_user_id',
  'decided_role',
  'comment',
] as const;

function toGate(
  row: Pick<Selectable<ApprovalsTable>, 'id' | 'run_id' | 'node_id' | 'step_seq' | 'status'>,
): GateApproval {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    stepSeq: row.step_seq,
    status: row.status,
  };
}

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
    decidedVia: row.decided_via,
    decidedByUserId: row.decided_by_user_id,
    decidedRole: row.decided_role,
    comment: row.comment,
  };
}

/**
 * With a scope, the api's reads and decisions see only that workspace's approvals (REQ-210). The
 * worker's gate writes and reads go by run id under its lease.
 */
export function createApprovalRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): ApprovalRepository {
  const ws = scope?.workspaceId;
  const inWorkspace = (eb: ExpressionBuilder<Database, 'approvals'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);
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
        .where(inWorkspace)
        .executeTakeFirst();
      return row === undefined ? null : toApproval(row);
    },

    async list(status) {
      let q = db
        .selectFrom('approvals as a')
        .innerJoin('runs as r', 'r.id', 'a.run_id')
        .select([
          'a.id',
          'a.run_id',
          'a.node_id',
          'a.step_seq',
          'a.message',
          'a.status',
          'a.decided_by',
          'a.decided_at',
          'a.created_at',
          'a.decided_via',
          'a.decided_by_user_id',
          'a.decided_role',
          'a.comment',
          'r.workflow_id',
        ])
        .limit(APPROVAL_LIST_LIMIT);
      // Pending oldest first, so past the cap the newest wait and none starves; history newest first.
      const dir = status === 'pending' ? 'asc' : 'desc';
      q = q.orderBy('a.created_at', dir).orderBy('a.id', dir);
      if (status !== undefined) q = q.where('a.status', '=', status);
      if (ws !== undefined) q = q.where('a.workspace_id', '=', ws);
      const rows = await q.execute();
      return rows.map((row) => ({ ...toApproval(row), workflowId: row.workflow_id }));
    },

    async getListed(id) {
      let q = db
        .selectFrom('approvals as a')
        .innerJoin('runs as r', 'r.id', 'a.run_id')
        .select([
          'a.id',
          'a.run_id',
          'a.node_id',
          'a.step_seq',
          'a.message',
          'a.status',
          'a.decided_by',
          'a.decided_at',
          'a.created_at',
          'a.decided_via',
          'a.decided_by_user_id',
          'a.decided_role',
          'a.comment',
          'r.workflow_id',
        ])
        .where('a.id', '=', id);
      if (ws !== undefined) q = q.where('a.workspace_id', '=', ws);
      const row = await q.executeTakeFirst();
      return row === undefined ? null : { ...toApproval(row), workflowId: row.workflow_id };
    },

    async listPage(query) {
      const { status, limit, after } = query;
      if (!Number.isInteger(limit) || limit < 1 || limit > APPROVAL_PAGE_MAX)
        throw new DomainError(
          'invalid_argument',
          `limit must be 1 to ${String(APPROVAL_PAGE_MAX)}`,
        );
      if (after !== undefined && toApprovalPageKey(after.createdAt, after.id) === null)
        throw new DomainError('invalid_argument', 'malformed approval page key');
      // The same order as `list`: pending oldest first, everything else newest first.
      const dir = status === 'pending' ? 'asc' : 'desc';
      let q = db
        .selectFrom('approvals as a')
        .innerJoin('runs as r', 'r.id', 'a.run_id')
        .select([
          'a.id',
          'a.run_id',
          'a.node_id',
          'a.step_seq',
          'a.message',
          'a.status',
          'a.decided_by',
          'a.decided_at',
          'a.created_at',
          'a.decided_via',
          'a.decided_by_user_id',
          'a.decided_role',
          'a.comment',
          'r.workflow_id',
          createdKey('a.created_at').as('created_key'),
        ])
        .orderBy('a.created_at', dir)
        .orderBy('a.id', dir)
        // One extra row says whether another page exists.
        .limit(limit + 1);
      if (status !== undefined) q = q.where('a.status', '=', status);
      if (ws !== undefined) q = q.where('a.workspace_id', '=', ws);
      if (after !== undefined)
        q = q.where(
          dir === 'asc'
            ? sql<boolean>`(a.created_at, a.id) > (${after.createdAt}::timestamptz, ${after.id})`
            : sql<boolean>`(a.created_at, a.id) < (${after.createdAt}::timestamptz, ${after.id})`,
        );
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        approvals: page.map((row) => ({ ...toApproval(row), workflowId: row.workflow_id })),
        next:
          rows.length > limit && last !== undefined
            ? emitKey(last.created_key, last.id, APPROVAL_ID, 'approvals')
            : null,
      };
    },

    async listDecisions(filter, limit, after) {
      if (!Number.isInteger(limit) || limit < 1)
        throw new DomainError('invalid_argument', 'limit must be a positive whole number');
      if (after !== undefined && toApprovalPageKey(after.createdAt, after.id) === null)
        throw new DomainError('invalid_argument', 'malformed decision page key');
      let q = db
        .selectFrom('approvals as a')
        .innerJoin('runs as r', 'r.id', 'a.run_id')
        .select([
          'a.id',
          'a.run_id',
          'a.node_id',
          'a.step_seq',
          'a.message',
          'a.status',
          'a.decided_by',
          'a.decided_at',
          'a.created_at',
          'a.decided_via',
          'a.decided_by_user_id',
          'a.decided_role',
          'a.comment',
          'r.workflow_id',
          createdKey('a.decided_at').as('decided_key'),
        ])
        .where('a.status', 'in', ['approved', 'rejected'])
        .orderBy('a.decided_at', 'desc')
        .orderBy('a.id', 'desc')
        .limit(limit + 1);
      if (ws !== undefined) q = q.where('a.workspace_id', '=', ws);
      const { decider, workflowId, outcome, from, to } = filter;
      if (decider !== undefined)
        q = q.where((eb) =>
          eb.or([eb('a.decided_by', '=', decider), eb('a.decided_by_user_id', '=', decider)]),
        );
      if (workflowId !== undefined) q = q.where('r.workflow_id', '=', workflowId);
      if (outcome !== undefined) q = q.where('a.status', '=', outcome);
      if (from !== undefined) q = q.where('a.decided_at', '>=', from);
      if (to !== undefined) q = q.where('a.decided_at', '<', to);
      if (after !== undefined)
        q = q.where(
          sql<boolean>`(a.decided_at, a.id) < (${after.createdAt}::timestamptz, ${after.id})`,
        );
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        decisions: page.map((row) => ({ ...toApproval(row), workflowId: row.workflow_id })),
        next:
          rows.length > limit && last !== undefined
            ? emitKey(last.decided_key, last.id, APPROVAL_ID, 'approvals')
            : null,
      };
    },

    async countPending() {
      const row = await db
        .selectFrom('approvals')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('status', '=', 'pending')
        .where(inWorkspace)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async listForRun(runId) {
      const rows = await db
        .selectFrom('approvals')
        .select(COLUMNS)
        .where('run_id', '=', runId)
        .where(inWorkspace)
        .orderBy('step_seq')
        .execute();
      return rows.map(toApproval);
    },

    async findRunId(id) {
      const row = await db
        .selectFrom('approvals')
        .select('run_id')
        .where('id', '=', id)
        .where(inWorkspace)
        .executeTakeFirst();
      return row?.run_id ?? null;
    },

    async pendingGateAt(runId, nodeId) {
      const row = await db
        .selectFrom('approvals')
        .select(['step_seq', 'created_at'])
        .where('run_id', '=', runId)
        .where('node_id', '=', nodeId)
        .where('status', '=', 'pending')
        .where(inWorkspace)
        .executeTakeFirst();
      return row === undefined ? null : { stepSeq: row.step_seq, openedAt: row.created_at };
    },
    async pendingAt(runId, nodeId) {
      // At most one gate of a run is pending (its job is parked on it), so one row or none.
      const row = await db
        .selectFrom('approvals')
        .select('id')
        .where('run_id', '=', runId)
        .where('node_id', '=', nodeId)
        .where('status', '=', 'pending')
        .where(inWorkspace)
        .executeTakeFirst();
      return row?.id ?? null;
    },

    async decidePending(id, decision, decider) {
      const d: Decider = typeof decider === 'string' ? { by: decider, via: 'demo_token' } : decider;
      const row = await db
        .updateTable('approvals')
        .set({
          status: decision,
          decided_by: d.by,
          decided_at: sql<Date>`now()`,
          decided_via: d.via,
          decided_by_user_id: d.userId ?? null,
          decided_role: d.role ?? null,
          comment: d.comment ?? null,
        })
        .where('id', '=', id)
        .where(inWorkspace)
        .where('status', '=', 'pending')
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return { kind: 'decided', approval: toApproval(row) };
      const found = await db
        .selectFrom('approvals')
        .select('id')
        .where('id', '=', id)
        .where(inWorkspace)
        .executeTakeFirst();
      return { kind: 'not_pending', exists: found !== undefined };
    },

    async closePending(runId) {
      const res = await db
        .updateTable('approvals')
        .set({ status: 'closed' })
        .where('run_id', '=', runId)
        .where(inWorkspace)
        .where('status', '=', 'pending')
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },

    async latestGateBefore(runId, stepSeq) {
      // Served by the UNIQUE (run_id, step_seq) index, then the steps primary key per row. The
      // park checkpoint writes the waiting step and its approval together, so the join always finds it.
      const row = await db
        .selectFrom('approvals as a')
        .innerJoin('steps as s', (join) =>
          join.onRef('s.run_id', '=', 'a.run_id').onRef('s.step_seq', '=', 'a.step_seq'),
        )
        .select(['a.id', 'a.run_id', 'a.node_id', 'a.step_seq', 'a.status'])
        .where('a.run_id', '=', runId)
        .where('a.step_seq', '<', stepSeq)
        .where('s.node_type', '=', 'approval')
        .orderBy('a.step_seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined ? null : toGate(row);
    },

    async atStep(runId, stepSeq) {
      const row = await db
        .selectFrom('approvals')
        .select(['id', 'run_id', 'node_id', 'step_seq', 'status'])
        .where('run_id', '=', runId)
        .where('step_seq', '=', stepSeq)
        .executeTakeFirst();
      return row === undefined ? null : toGate(row);
    },
  };
}

/**
 * The pending-gate count for the api's gauge, read in its own transaction that sets the
 * workspace, since the api's database role sees no rows without it (REQ-219).
 */
export function pendingApprovalCount(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): Promise<number> {
  return withWorkspace(db, scope.workspaceId, (ex) =>
    createApprovalRepository(ex, scope).countPending(),
  );
}
