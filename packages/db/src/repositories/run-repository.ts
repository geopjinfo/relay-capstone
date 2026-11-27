import { sql, type Kysely, type Selectable } from 'kysely';
import { z } from 'zod';
import { parseDefinition, type Lease, type WorkflowDefinition } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import { leaseHeld, requireLease } from './lease-guard.js';
import type { Database, RunsTable, RunStatusColumn } from '../schema/tables.js';

export type RunStatus = RunStatusColumn;
export type TriggerType = 'manual' | 'webhook';

export interface RunError {
  readonly code: string;
  readonly message: string;
  readonly node_id?: string;
}

/** Everything the worker reloads after a claim (crash-only design, SAD 13.1.1). */
export interface RunState {
  readonly id: string;
  readonly workflowId: string;
  readonly status: RunStatus;
  /** The definition at trigger time; the run executes only this (REQ-004). */
  readonly snapshot: WorkflowDefinition;
  readonly triggerType: TriggerType;
  readonly input: Readonly<Record<string, unknown>>;
  readonly currentNodeId: string | null;
  readonly stepsExecuted: number;
  readonly aiTokensUsed: number;
  readonly error: RunError | null;
  readonly cancelRequestedAt: Date | null;
  readonly reclaimCount: number;
  readonly traceId: string | null;
  readonly traceParent: string | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

export interface NewRun {
  readonly runId: string;
  readonly workflowId: string;
  /** The published definition the caller checked (webhook secret, status). */
  readonly snapshot: WorkflowDefinition;
  readonly triggerType: TriggerType;
  readonly input: Readonly<Record<string, unknown>>;
  readonly traceId: string;
  readonly traceParent: string | null;
}

export type CreateRunOutcome =
  | { readonly kind: 'created'; readonly run: RunState }
  /** The workflow is missing or a draft. */
  | { readonly kind: 'not_published' }
  /** Still published, but its definition changed since the caller read it; read again. */
  | { readonly kind: 'changed' };

export type CancelRequestOutcome = 'requested' | 'terminal' | 'not_found';

/** What one checkpoint changes on the run. Omitted fields stay as they are. */
export interface RunChange {
  readonly currentNodeId?: string | null;
  /** True only in the checkpoint that first inserts a step_seq's row (D-023). */
  readonly countStep?: boolean;
  readonly addTokens?: number;
  /** A poison-run release counts toward the reclaim cap like an expired lease (SAD 9g). */
  readonly countReclaim?: boolean;
  readonly status?: Exclude<RunStatus, 'queued'>;
  readonly error?: RunError | null;
}

export interface RunRepository {
  /**
   * Inserts a `queued` run whose snapshot is `snapshot`, starting at its entry node, only while
   * that exact definition is the published one. The caller enqueues its job in the same
   * transaction (SAD 9a).
   */
  createQueued(run: NewRun): Promise<CreateRunOutcome>;
  load(runId: string): Promise<RunState | null>;
  /** A fenced checkpoint write; a terminal status also sets finished_at. */
  advance(lease: Lease, change: RunChange): Promise<void>;
  /** Read right after the fence, so the flag can't change before commit (SAD 9b). */
  cancelRequested(lease: Lease): Promise<boolean>;
  /**
   * The api's flag path (SAD 9h). Takes the job row lock itself first (a no-op if the caller
   * already holds it), so the flag can't land between a worker's fence and its commit. Keeps the
   * first request time, so a second click changes nothing.
   */
  requestCancel(runId: string): Promise<CancelRequestOutcome>;
  /**
   * The api ends a run no worker holds (reject, and cancel of an unleased run): `cancelled` with
   * `error` and `finished_at`. Call after `jobs.lockForUpdate` and `jobs.endUnleased`, and only
   * once the caller has seen the job `parked`, or `ready` with no open `dispatching` row (that
   * case takes the flag path, SAD 9h). False when the run is already terminal or missing.
   */
  cancelUnleased(runId: string, error: RunError): Promise<boolean>;
}

const TERMINAL: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

const jsonObject = z.record(z.string(), z.unknown());
const runError = z.object({
  code: z.string(),
  message: z.string(),
  node_id: z.string().optional(),
});

const COLUMNS = [
  'id',
  'workflow_id',
  'status',
  'definition_snapshot',
  'trigger_type',
  'input',
  'current_node_id',
  'steps_executed',
  'ai_tokens_used',
  'error',
  'cancel_requested_at',
  'reclaim_count',
  'trace_id',
  'trace_parent',
  'created_at',
  'started_at',
  'finished_at',
] as const;

function bad(runId: string, column: string, cause?: unknown): RepositoryError {
  return new RepositoryError('unexpected_row', `runs.${column} of ${runId} does not parse`, {
    cause,
  });
}

export function toRunState(row: Pick<Selectable<RunsTable>, (typeof COLUMNS)[number]>): RunState {
  const snapshot = parseDefinition(row.definition_snapshot);
  if (!snapshot.ok) throw bad(row.id, 'definition_snapshot', snapshot.issues);
  const input = jsonObject.safeParse(row.input);
  if (!input.success) throw bad(row.id, 'input', input.error);
  let error: RunError | null = null;
  if (row.error !== null) {
    const parsed = runError.safeParse(row.error);
    if (!parsed.success) throw bad(row.id, 'error', parsed.error);
    const { node_id: nodeId, ...rest } = parsed.data;
    error = nodeId === undefined ? rest : { ...rest, node_id: nodeId };
  }
  return {
    id: row.id,
    workflowId: row.workflow_id,
    status: row.status,
    snapshot: snapshot.definition,
    triggerType: row.trigger_type,
    input: input.data,
    currentNodeId: row.current_node_id,
    stepsExecuted: row.steps_executed,
    aiTokensUsed: row.ai_tokens_used,
    error,
    cancelRequestedAt: row.cancel_requested_at,
    reclaimCount: row.reclaim_count,
    traceId: row.trace_id,
    traceParent: row.trace_parent,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function createRunRepository(db: Kysely<Database>): RunRepository {
  return {
    async createQueued(run) {
      const snapshot = JSON.stringify(run.snapshot);
      const row = await db
        .insertInto('runs')
        .columns([
          'id',
          'workflow_id',
          'definition_snapshot',
          'status',
          'trigger_type',
          'input',
          'current_node_id',
          'trace_id',
          'trace_parent',
        ])
        .expression((eb) =>
          eb
            .selectFrom('workflows')
            .select([
              sql<string>`${run.runId}`.as('id'),
              'id as workflow_id',
              sql<string>`${snapshot}::jsonb`.as('definition_snapshot'),
              sql<RunStatus>`'queued'`.as('status'),
              sql<TriggerType>`${run.triggerType}`.as('trigger_type'),
              sql<string>`${JSON.stringify(run.input)}::jsonb`.as('input'),
              sql<string>`${run.snapshot.entry}`.as('current_node_id'),
              sql<string>`${run.traceId}`.as('trace_id'),
              sql<string | null>`${run.traceParent}`.as('trace_parent'),
            ])
            .where('id', '=', run.workflowId)
            .where('status', '=', 'published')
            .where('definition', '=', sql`${snapshot}::jsonb`),
        )
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return { kind: 'created', run: toRunState(row) };
      const wf = await db
        .selectFrom('workflows')
        .select('status')
        .where('id', '=', run.workflowId)
        .executeTakeFirst();
      return wf?.status === 'published' ? { kind: 'changed' } : { kind: 'not_published' };
    },

    async load(runId) {
      const row = await db
        .selectFrom('runs')
        .select(COLUMNS)
        .where('id', '=', runId)
        .executeTakeFirst();
      return row === undefined ? null : toRunState(row);
    },

    async advance(lease, change) {
      const terminal = change.status !== undefined && TERMINAL.includes(change.status);
      const res = await db
        .updateTable('runs')
        .set({
          ...(change.currentNodeId === undefined ? {} : { current_node_id: change.currentNodeId }),
          ...(change.status === undefined ? {} : { status: change.status }),
          ...(change.error === undefined
            ? {}
            : { error: change.error === null ? null : JSON.stringify(change.error) }),
          ...(terminal ? { finished_at: sql<Date>`now()` } : {}),
          steps_executed: sql<number>`steps_executed + ${change.countStep === true ? 1 : 0}`,
          ai_tokens_used: sql<number>`ai_tokens_used + ${change.addTokens ?? 0}`,
          ...(change.countReclaim === true
            ? { reclaim_count: sql<number>`reclaim_count + 1` }
            : {}),
        })
        .where('id', '=', lease.runId)
        .where('status', 'not in', TERMINAL)
        .where(leaseHeld(lease))
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 1) return;
      // The lease first: a stale holder must see LeaseLostError even if the run has since ended.
      await requireLease(db, lease);
      const run = await db
        .selectFrom('runs')
        .select('status')
        .where('id', '=', lease.runId)
        .executeTakeFirst();
      throw new RepositoryError(
        'unexpected_row',
        run === undefined
          ? `run ${lease.runId} not found`
          : `run ${lease.runId} is already ${run.status}`,
      );
    },

    async cancelUnleased(runId, error) {
      const res = await db
        .updateTable('runs')
        .set({ status: 'cancelled', error: JSON.stringify(error), finished_at: sql<Date>`now()` })
        .where('id', '=', runId)
        .where('status', 'not in', TERMINAL)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async requestCancel(runId) {
      // Jobs first (D-067): waits out a checkpoint in progress.
      await db
        .selectFrom('jobs')
        .select('run_id')
        .where('run_id', '=', runId)
        .forUpdate()
        .execute();
      const res = await db
        .updateTable('runs')
        .set({ cancel_requested_at: sql<Date>`coalesce(cancel_requested_at, now())` })
        .where('id', '=', runId)
        .where('status', 'not in', TERMINAL)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 1) return 'requested';
      const run = await db
        .selectFrom('runs')
        .select('id')
        .where('id', '=', runId)
        .executeTakeFirst();
      return run === undefined ? 'not_found' : 'terminal';
    },

    async cancelRequested(lease) {
      const row = await db
        .selectFrom('runs')
        .select('cancel_requested_at')
        .where('id', '=', lease.runId)
        .executeTakeFirst();
      if (row === undefined)
        throw new RepositoryError('unexpected_row', `run ${lease.runId} not found`);
      return row.cancel_requested_at !== null;
    },
  };
}
