import { sql, type Kysely, type Selectable, type SqlBool } from 'kysely';
import type { Lease } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import type { Database, StepsTable, StepStatusColumn } from '../schema/tables.js';
import { leaseHeld, requireLease, toSafeInt } from './lease-guard.js';

export type StepStatus = StepStatusColumn;
export type OpenStepStatus = 'dispatching' | 'retry_wait' | 'waiting';
export type FinalStepStatus = 'succeeded' | 'failed' | 'cancelled';

/** The engine's StepError as stored in steps.error; status and body are kept for upstream_http. */
export interface StepError {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly body?: unknown;
}

export interface StepRecord {
  readonly id: number;
  readonly runId: string;
  readonly stepSeq: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: StepStatus;
  readonly attempt: number;
  readonly nextAttemptAt: Date | null;
  readonly resolvedInput: unknown;
  readonly output: unknown;
  readonly error: unknown;
  readonly attempts: unknown;
  readonly tokensPrompt: number | null;
  readonly tokensCompletion: number | null;
  readonly idempotencyKey: string | null;
  readonly resumeAt: Date | null;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly durationMs: number | null;
  readonly carriedFrom?: { readonly runId: string; readonly stepSeq: number };
  readonly carriedSend?: true;
  readonly approvalMessage?: string;
  readonly dispatchState?: 'pending' | 'unknown' | 'no_effect';
}

/** The run's one open row, which a resume reuses with its step_seq and key (SAD 9b). */
export interface OpenStep {
  readonly stepSeq: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: OpenStepStatus;
  readonly idempotencyKey: string | null;
  readonly attempt: number;
  readonly resumeAt: Date | null;
}

/** One checkpoint's write of one step row. Times are delays; SQL adds them to now(). */
export interface StepWrite {
  readonly stepSeq: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: StepStatus;
  readonly attempt: number;
  /** Side effects only; built by the engine's keyFor, never here (D-004). */
  readonly idempotencyKey?: string | null;
  /** Params after templates, secrets already redacted by the caller. */
  readonly resolvedInput?: unknown;
  readonly output?: unknown;
  readonly error?: StepError | null;
  readonly attempts?: unknown;
  readonly tokens?: { readonly prompt: number; readonly completion: number };
  /** `retry_wait`: when the next attempt may run, from now. */
  readonly nextAttemptAfterMs?: number;
  /** `waiting` on a delay: written once, never recomputed (REQ-010). */
  readonly resumeAfterMs?: number;
  /** How long the attempt ran before this checkpoint; backdates a new row's started_at. */
  readonly elapsedMs?: number;
  /** The worker proved that this execution of the dispatch made no upstream send. */
  readonly dispatchProvedNoEffect?: boolean;
}

export type StepWriteOutcome = 'inserted' | 'updated';

export interface StepRepository {
  findOpen(runId: string): Promise<OpenStep | null>;
  /** The trace, in step_seq order. */
  listForRun(runId: string): Promise<readonly StepRecord[]>;
  /**
   * `listForRun` without the I/O columns (resolved input, output, attempts), which come back
   * null, so a run detail page doesn't read every payload (REQ-227). Api read, no lock.
   */
  listSummariesForRun(runId: string): Promise<readonly StepRecord[]>;
  /** One step of a run with its I/O, or null (REQ-227). Api read, no lock. */
  getForRun(runId: string, stepSeq: number): Promise<StepRecord | null>;
  /**
   * Inserts the step_seq's row, or updates it while it is still open. A final row is never
   * rewritten. `inserted` tells the caller to count the step once (D-023).
   */
  write(lease: Lease, step: StepWrite): Promise<StepWriteOutcome>;
  /** Clears proof eligibility before a reclaimed dispatch is executed again. Call after fencing. */
  markDispatchReclaimed(lease: Lease, stepSeq: number): Promise<void>;
  /**
   * The api's reject and cancel of a run no worker holds: `waiting` and `retry_wait` rows go
   * `cancelled`. A `dispatching` row is never touched, since its call may have landed and only a
   * re-send may close it (SAD 9h). Call after `jobs.lockForUpdate` and `jobs.endUnleased`.
   */
  cancelUnleasedWaits(runId: string, error: StepError): Promise<number>;
  /** Whether a `dispatching` row is open: a released run with one takes the cancel flag path. */
  hasOpenDispatching(runId: string): Promise<boolean>;
  /** Ends any open row when the run ends `failed` or `cancelled`; returns how many. */
  closeOpen(lease: Lease, status: 'failed' | 'cancelled', error: StepError | null): Promise<number>;
  /**
   * The highest step_seq before `beforeSeq` whose node type is sensitive, or null. With
   * `approvals.latestGateBefore`, it tells the gate whether that approval was already used (D-081).
   */
  latestSensitiveStepBefore(
    runId: string,
    beforeSeq: number,
    nodeTypes: readonly string[],
  ): Promise<number | null>;
}

const OPEN: readonly OpenStepStatus[] = ['dispatching', 'retry_wait', 'waiting'];
const FINAL: readonly StepStatus[] = ['succeeded', 'failed', 'cancelled'];

const isOpen = (s: StepStatus): s is OpenStepStatus =>
  s === 'dispatching' || s === 'retry_wait' || s === 'waiting';

// Every column but the three that hold payloads.
const SUMMARY_COLUMNS = [
  'id',
  'run_id',
  'step_seq',
  'node_id',
  'node_type',
  'status',
  'attempt',
  'next_attempt_at',
  'error',
  'tokens_prompt',
  'tokens_completion',
  'idempotency_key',
  'resume_at',
  'started_at',
  'finished_at',
  'duration_ms',
  'workspace_id',
  'carried_from_run_id',
  'carried_from_step_seq',
  'carried_send',
  'approval_message',
  'dispatch_state',
] as const;

const toJson = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));

function toStep(row: Selectable<StepsTable>): StepRecord {
  return {
    id: toSafeInt(row.id, 'steps.id'),
    runId: row.run_id,
    stepSeq: row.step_seq,
    nodeId: row.node_id,
    nodeType: row.node_type,
    status: row.status,
    attempt: row.attempt,
    nextAttemptAt: row.next_attempt_at,
    resolvedInput: row.resolved_input,
    output: row.output,
    error: row.error,
    attempts: row.attempts,
    tokensPrompt: row.tokens_prompt,
    tokensCompletion: row.tokens_completion,
    idempotencyKey: row.idempotency_key,
    resumeAt: row.resume_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    ...(row.carried_from_run_id == null || row.carried_from_step_seq == null
      ? {}
      : { carriedFrom: { runId: row.carried_from_run_id, stepSeq: row.carried_from_step_seq } }),
    ...(row.carried_send ? { carriedSend: true } : {}),
    ...(row.approval_message == null ? {} : { approvalMessage: row.approval_message }),
    ...(row.dispatch_state == null ? {} : { dispatchState: row.dispatch_state }),
  };
}

export function createStepRepository(db: Kysely<Database>): StepRepository {
  return {
    async findOpen(runId) {
      const row = await db
        .selectFrom('steps')
        .selectAll()
        .where('run_id', '=', runId)
        .where('status', 'in', OPEN)
        .executeTakeFirst();
      if (row === undefined) return null;
      if (!isOpen(row.status)) throw new RepositoryError('unexpected_row', 'open step is not open');
      return {
        stepSeq: row.step_seq,
        nodeId: row.node_id,
        nodeType: row.node_type,
        status: row.status,
        idempotencyKey: row.idempotency_key,
        attempt: row.attempt,
        resumeAt: row.resume_at,
      };
    },

    async listSummariesForRun(runId) {
      const rows = await db
        .selectFrom('steps')
        .select(SUMMARY_COLUMNS)
        .where('run_id', '=', runId)
        .orderBy('step_seq')
        .execute();
      return rows.map((row) =>
        toStep({ ...row, resolved_input: null, output: null, attempts: null }),
      );
    },

    async getForRun(runId, stepSeq) {
      const row = await db
        .selectFrom('steps')
        .selectAll()
        .where('run_id', '=', runId)
        .where('step_seq', '=', stepSeq)
        .executeTakeFirst();
      return row === undefined ? null : toStep(row);
    },

    async listForRun(runId) {
      const rows = await db
        .selectFrom('steps')
        .selectAll()
        .where('run_id', '=', runId)
        .orderBy('step_seq')
        .execute();
      return rows.map(toStep);
    },

    async markDispatchReclaimed(lease, stepSeq) {
      await db
        .updateTable('steps')
        .set({ dispatch_state: 'unknown' })
        .where('run_id', '=', lease.runId)
        .where('step_seq', '=', stepSeq)
        .where('status', '=', 'dispatching')
        .execute();
    },

    async write(lease, step) {
      const final = FINAL.includes(step.status);
      const nextAttemptAt =
        step.nextAttemptAfterMs === undefined
          ? sql<Date | null>`NULL::timestamptz`
          : sql<Date>`now() + ${step.nextAttemptAfterMs} * interval '1 millisecond'`;
      const resumeAt =
        step.resumeAfterMs === undefined
          ? sql<Date | null>`NULL::timestamptz`
          : sql<Date>`now() + ${step.resumeAfterMs} * interval '1 millisecond'`;
      const finishedAt = final ? sql<Date>`now()` : sql<Date | null>`NULL::timestamptz`;
      const elapsed = Math.max(0, Math.round(step.elapsedMs ?? 0));
      // INSERT ... SELECT ... WHERE <lease held>: a stale lease inserts nothing. ON CONFLICT
      // reuses the open row of this step_seq and never touches a final one.
      const row = await db
        .insertInto('steps')
        .columns([
          'run_id',
          'step_seq',
          'node_id',
          'node_type',
          'status',
          'attempt',
          'idempotency_key',
          'resolved_input',
          'output',
          'error',
          'attempts',
          'tokens_prompt',
          'tokens_completion',
          'next_attempt_at',
          'resume_at',
          'started_at',
          'finished_at',
          'duration_ms',
        ])
        .expression(
          db
            .selectNoFrom([
              sql<string>`${lease.runId}`.as('run_id'),
              sql<number>`${step.stepSeq}::integer`.as('step_seq'),
              sql<string>`${step.nodeId}`.as('node_id'),
              sql<string>`${step.nodeType}`.as('node_type'),
              sql<StepStatus>`${step.status}`.as('status'),
              sql<number>`${step.attempt}::integer`.as('attempt'),
              sql<string | null>`${step.idempotencyKey ?? null}`.as('idempotency_key'),
              sql<string | null>`${toJson(step.resolvedInput)}::jsonb`.as('resolved_input'),
              sql<string | null>`${toJson(step.output)}::jsonb`.as('output'),
              sql<string | null>`${toJson(step.error)}::jsonb`.as('error'),
              sql<string | null>`${toJson(step.attempts)}::jsonb`.as('attempts'),
              sql<number | null>`${step.tokens?.prompt ?? null}::integer`.as('tokens_prompt'),
              sql<number | null>`${step.tokens?.completion ?? null}::integer`.as(
                'tokens_completion',
              ),
              nextAttemptAt.as('next_attempt_at'),
              resumeAt.as('resume_at'),
              sql<Date>`now() - ${elapsed} * interval '1 millisecond'`.as('started_at'),
              finishedAt.as('finished_at'),
              sql<number | null>`CASE WHEN ${final} THEN ${elapsed}::integer END`.as('duration_ms'),
            ])
            .where(leaseHeld(lease)),
        )
        .onConflict((oc) =>
          oc
            .columns(['run_id', 'step_seq'])
            .doUpdateSet({
              status: sql<StepStatus>`excluded.status`,
              attempt: sql<number>`excluded.attempt`,
              // The key is fixed once written: a resume or retry reuses it (REQ-009).
              idempotency_key: sql<
                string | null
              >`coalesce(steps.idempotency_key, excluded.idempotency_key)`,
              // Proof from a fresh dispatch survives a retry wait. Earlier uncertainty survives too.
              ...(step.dispatchProvedNoEffect === true && (final || step.status === 'retry_wait')
                ? {
                    dispatch_state: sql<Selectable<StepsTable>['dispatch_state']>`
                      CASE WHEN steps.dispatch_state = 'pending' THEN 'no_effect'
                        ELSE steps.dispatch_state END`,
                  }
                : {}),
              resolved_input: sql<
                string | null
              >`coalesce(excluded.resolved_input, steps.resolved_input)`,
              output: sql<string | null>`excluded.output`,
              error: sql<string | null>`excluded.error`,
              attempts: sql<string | null>`coalesce(excluded.attempts, steps.attempts)`,
              tokens_prompt: sql<
                number | null
              >`coalesce(excluded.tokens_prompt, steps.tokens_prompt)`,
              tokens_completion: sql<
                number | null
              >`coalesce(excluded.tokens_completion, steps.tokens_completion)`,
              next_attempt_at: sql<Date | null>`excluded.next_attempt_at`,
              resume_at: sql<Date | null>`coalesce(steps.resume_at, excluded.resume_at)`,
              finished_at: sql<Date | null>`excluded.finished_at`,
              duration_ms: sql<number | null>`CASE WHEN excluded.finished_at IS NULL THEN NULL
                ELSE (extract(epoch FROM excluded.finished_at - steps.started_at) * 1000)::integer END`,
            })
            .where('steps.status', 'in', OPEN)
            // The open row must be this node's: a planner bug can't finish another node's step.
            .where(sql<SqlBool>`steps.node_id = excluded.node_id`)
            .where(sql<SqlBool>`steps.node_type = excluded.node_type`),
        )
        // xmax is 0 on a freshly inserted tuple and holds our xid on an ON CONFLICT update
        // (PG 16), so this tells the D-023 count which path ran. Pinned by the REQ-053 tests.
        .returning(sql<boolean>`(xmax = 0)`.as('inserted'))
        .executeTakeFirst();
      if (row !== undefined) return row.inserted ? 'inserted' : 'updated';

      // The lease first: a stale holder must see LeaseLostError, whatever the new owner wrote.
      await requireLease(db, lease);
      const existing = await db
        .selectFrom('steps')
        .select(['status', 'node_id', 'node_type'])
        .where('run_id', '=', lease.runId)
        .where('step_seq', '=', step.stepSeq)
        .executeTakeFirst();
      const label = `step ${String(step.stepSeq)} of ${lease.runId}`;
      if (existing === undefined) {
        throw new RepositoryError('unexpected_row', `${label} was neither inserted nor found`);
      }
      if (!isOpen(existing.status)) {
        throw new RepositoryError('unexpected_row', `${label} is already ${existing.status}`);
      }
      throw new RepositoryError(
        'unexpected_row',
        `${label} is open for ${existing.node_id} (${existing.node_type}), not ${step.nodeId} (${step.nodeType})`,
      );
    },

    async latestSensitiveStepBefore(runId, beforeSeq, nodeTypes) {
      if (nodeTypes.length === 0) return null;
      // Served by the UNIQUE (run_id, step_seq) index.
      const row = await db
        .selectFrom('steps')
        .select((eb) => eb.fn.max('step_seq').as('seq'))
        .where('run_id', '=', runId)
        .where('step_seq', '<', beforeSeq)
        .where('node_type', 'in', nodeTypes)
        .executeTakeFirst();
      return row?.seq ?? null;
    },

    async cancelUnleasedWaits(runId, error) {
      const res = await db
        .updateTable('steps')
        .set({
          status: 'cancelled',
          error: toJson(error),
          next_attempt_at: null,
          finished_at: sql<Date>`now()`,
          duration_ms: sql<number>`(extract(epoch FROM now() - started_at) * 1000)::integer`,
        })
        .where('run_id', '=', runId)
        .where('status', 'in', ['waiting', 'retry_wait'])
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },

    async hasOpenDispatching(runId) {
      const row = await db
        .selectFrom('steps')
        .select('id')
        .where('run_id', '=', runId)
        .where('status', '=', 'dispatching')
        .limit(1)
        .executeTakeFirst();
      return row !== undefined;
    },

    // 0 rows is ambiguous here (no open row, or the lease is gone); only call it after the fence.
    async closeOpen(lease, status, error) {
      const res = await db
        .updateTable('steps')
        .set({
          status,
          error: toJson(error),
          next_attempt_at: null,
          finished_at: sql<Date>`now()`,
          duration_ms: sql<number>`(extract(epoch FROM now() - started_at) * 1000)::integer`,
        })
        .where('run_id', '=', lease.runId)
        .where('status', 'in', OPEN)
        .where(leaseHeld(lease))
        .executeTakeFirst();
      return Number(res.numUpdatedRows);
    },
  };
}
