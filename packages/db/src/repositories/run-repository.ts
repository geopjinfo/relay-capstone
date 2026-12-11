import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type Selectable,
  type SqlBool,
} from 'kysely';
import { z } from 'zod';
import {
  DomainError,
  FAILURE_TRIGGER,
  onFailureSchema,
  parseDefinition,
  requiredFeatures,
  runRuntimeLimitsSchema,
  type RunRuntimeLimits,
  type Lease,
  type WorkflowDefinition,
} from '@relay/engine';
import { RepositoryError } from '../errors.js';
import { withPinnedConnectionFeatures } from './pinned-connection-features.js';
import { leaseHeld, requireLease } from './lease-guard.js';
import {
  CANCEL_REASON_ERRORS,
  type CancelReason,
  type Database,
  type RunsTable,
  type RunStatusColumn,
} from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export type RunStatus = RunStatusColumn;

export type LimitCancelError = (typeof CANCEL_REASON_ERRORS)[CancelReason];

/** Where an `overLimits` page ends. */
export interface OverLimitKey {
  readonly createdAt: Date;
  readonly runId: string;
}
export interface OverLimit extends OverLimitKey {
  readonly reason: CancelReason;
}
export type TriggerType = 'manual' | 'webhook' | 'schedule' | 'on_failure' | 'call_workflow';

export interface RunError {
  readonly code: string;
  readonly message: string;
  readonly node_id?: string;
}

type FailureSource =
  | { readonly kind: 'malformed'; readonly column: 'definition_snapshot' | 'error' | 'finished_at' }
  | {
      readonly kind: 'routable';
      readonly handlerId: string;
      readonly errorCode: string | undefined;
      readonly nodeId: string | undefined;
      readonly finishedAt: Date | null;
      /** The failed run's trigger input, for its handler's undo steps (REQ-583); null if not an object. */
      readonly input: Readonly<Record<string, unknown>> | null;
      /** Each node's latest succeeded step the run ran itself (not carried), in node id order. */
      readonly succeeded: readonly FailureStep[];
    };

/** A node of a failed run that succeeded, as its handler sees it (REQ-583). */
export interface FailureStep {
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly output: unknown;
  /** The output was over FAILURE_OUTPUT_MAX_BYTES of JSON text, so it wasn't read. */
  readonly outputOmitted?: true;
}

/** The largest step output a failure handler is handed (REQ-583). */
export const FAILURE_OUTPUT_MAX_BYTES = 32 * 1024;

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
  readonly workspaceId: string;
  /** Secret name to the version the trigger pinned (REQ-223); empty when none is referenced. */
  readonly secretPins: Readonly<Record<string, number>>;
  /**
   * The tenant whose bindings the trigger applied, and each definition name it replaced with
   * that tenant's secret (REQ-384); `secretPins` holds the bound secret's version under the
   * definition name. Absent for every other run.
   */
  readonly secretBinding?: SecretBinding;
  /** Connection name to the version the trigger pinned (REQ-460); absent in fakes means none. */
  readonly connectionPins?: Readonly<Record<string, number>>;
  /** AI route name to the version the run pinned on first use (REQ-416); absent in fakes means none. */
  readonly routePins?: Readonly<Record<string, number>>;
  /** The person who started a manual run (REQ-214); absent or null otherwise. */
  readonly triggeredByUserId?: string | null;
  /** The version the run executes (REQ-220); null for runs from before versions; absent in fakes. */
  readonly workflowVersion?: number | null;
  /** The run this one re-runs (REQ-230); null for every other run, or once that run is purged. */
  readonly rerunOf?: string | null;
  /** The failed run a handler run was started for (REQ-238); null for other runs. */
  readonly failureOf?: string | null;
  readonly recoveryOf?: string | null;
  readonly recoveryContinuation?: RecoveryContinuation | null;
  /** Node id to model, pinned at the first claim with RELAY_AI_NODE_MODELS on (REQ-289); null until then. */
  readonly aiNodeModels?: Readonly<Record<string, string>> | null;
  /** The org plan's runtime limits stamped when the run was created (REQ-765); absent means none. */
  readonly runtimeLimits?: RunRuntimeLimits;
}

const secretBinding = z.strictObject({
  tenant: z.string().min(1),
  aliases: z.record(z.string(), z.string()),
});
export type SecretBinding = z.infer<typeof secretBinding>;

const recoveryContinuation = z.strictObject({
  gateStepSeq: z.int().positive(),
  gateNodeId: z.string(),
  message: z.string(),
  targetNodeId: z.string(),
});
export type RecoveryContinuation = z.infer<typeof recoveryContinuation>;

export interface NewRun {
  readonly runId: string;
  readonly workflowId: string;
  /** The published definition the caller checked (webhook secret, status). */
  readonly snapshot: WorkflowDefinition;
  /**
   * The published version `snapshot` is (REQ-220): the insert happens only while that version
   * still serves, and the run records it. Versions never change, so the number is the check.
   */
  readonly workflowVersion: number;
  readonly triggerType: TriggerType;
  readonly input: Readonly<Record<string, unknown>>;
  readonly traceId: string;
  readonly traceParent: string | null;
  /** The secret versions this run uses (REQ-223); omitted means none. */
  readonly secretPins?: Readonly<Record<string, number>>;
  /** A tenant's bindings applied to `secretPins` (REQ-384); omitted means none. */
  readonly secretBinding?: SecretBinding;
  /** The connection versions this run uses (REQ-460); omitted means none. */
  readonly connectionPins?: Readonly<Record<string, number>>;
  /** Its job will carry priority credit (REQ-265), so only a credit-aware worker may claim it. */
  readonly priorityCredit?: boolean;
  /** The run's job carries a concurrency key (REQ-264): only the keyed claim may take it. */
  readonly concurrencyKey?: boolean;
  /** The run's job carries a throttle (REQ-266): only a throttle-counting worker may take it. */
  readonly throttleKey?: boolean;
  /** A signed-in person's manual trigger (REQ-214). */
  readonly triggeredByUserId?: string | null;
  /** The schedule occurrence a `schedule` run fires for (REQ-233); required for that type only. */
  readonly scheduledFor?: Date;
  /** The run this one re-runs (REQ-230). */
  readonly rerunOf?: string;
  /** The source failure claimed by a run created by the failures consumer (REQ-238). */
  readonly failureOf?: string;
  /**
   * The `call_workflow` step that starts this child run (REQ-285); with it the trigger type must
   * be `call_workflow`. A second child for one parent step inserts nothing and is a duplicate.
   */
  readonly parent?: {
    readonly runId: string;
    readonly stepSeq: number;
    /** The child's depth: the parent's plus one, at most 3. */
    readonly depth: number;
  };
  /**
   * Record `workflowVersion` even if another version serves now: a re-run of the original version
   * (REQ-230, D-326). The workflow must still be published. Without it the insert checks that
   * `workflowVersion` is the serving one.
   */
  readonly pinVersion?: boolean;
}

export type CreateRunOutcome =
  | { readonly kind: 'created'; readonly run: RunState }
  /** The workflow is missing or a draft. */
  | { readonly kind: 'not_published' }
  /**
   * A run for this schedule occurrence (REQ-233), or a handler run for this failed run
   * (REQ-238), already exists; nothing was inserted.
   */
  | { readonly kind: 'duplicate'; readonly runId: string }
  /** Still published, but another version serves since the caller read it; read again. */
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

/**
 * Where a page of the run list ends. `createdAt` is UTC text with microseconds, the precision
 * Postgres stores: a `Date` keeps milliseconds only, so a key built from one could skip or
 * repeat runs created within the same millisecond (D-170).
 */
export interface RunPageKey {
  readonly createdAt: string;
  readonly id: string;
}

/** A run list row: no input and only the snapshot's name, so nothing to redact (REQ-044). */
export interface RunSummary {
  readonly id: string;
  readonly workflowId: string;
  /** The name in the run's snapshot: what the workflow was called when the run started. */
  readonly workflowName: string;
  readonly status: RunStatus;
  readonly triggerType: TriggerType;
  readonly error: RunError | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

/** Run list filters (REQ-225); each one set narrows the page, and they combine with AND. */
export interface RunListFilter {
  readonly statuses?: readonly RunStatus[];
  readonly triggerType?: TriggerType;
  readonly errorCode?: string;
  /** Inclusive; RFC 3339 UTC text, kept as text so sub-millisecond bounds aren't cut (D-170). */
  readonly createdFrom?: string;
  /** Exclusive; same format. */
  readonly createdTo?: string;
  /** Letters, digits, `_` and `-` only; matched literally, never as a LIKE pattern. */
  readonly idPrefix?: string;
  /** Only runs with no `acknowledged` audit row (REQ-372); served by 0106's partial index. */
  readonly unacknowledged?: boolean;
  /** Only running runs with a step in `retry_wait` (REQ-369); a probe of steps_one_open_per_run. */
  readonly retrying?: boolean;
  /** Only finished runs whose finished_at - started_at is at least this many ms (REQ-227). */
  readonly minDurationMs?: number;
}

/** A listed run's step rows so far, and how many succeeded (REQ-227). */
export interface StepCounts {
  readonly total: number;
  readonly succeeded: number;
}

/** A run's step waiting for its next attempt (REQ-369). */
export interface OpenRetry {
  readonly nodeId: string;
  readonly stepSeq: number;
  /** The step's `attempt`: how many attempts have failed so far. */
  readonly failedAttempts: number;
  readonly nextAttemptAt: Date;
}

export interface RunPageQuery extends RunListFilter {
  readonly workflowId?: string;
  /** 1 to RUN_PAGE_MAX. */
  readonly limit: number;
  /** The previous page's `next`; omitted for the first page. */
  readonly after?: RunPageKey;
}

export interface RunPage {
  readonly runs: readonly RunSummary[];
  /** Null on the last page. */
  readonly next: RunPageKey | null;
}

export const RUN_PAGE_MAX = 200;

const KEY_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.(\d{3})\d{3}Z$/;
const RUN_ID = /^run_[A-Za-z0-9-]{1,64}$/;

/**
 * Checks a decoded cursor's parts, so a forged one is a 400 at the boundary instead of a cast
 * error in Postgres. The round trip through `Date` rejects 2026-02-30 and 24:00.
 */
export function toRunPageKey(createdAt: string, id: string): RunPageKey | null {
  if (!KEY_TIME.test(createdAt) || !RUN_ID.test(id)) return null;
  // Postgres has no year 0, though Date accepts it.
  if (createdAt.startsWith('0000')) return null;
  const ms = `${createdAt.slice(0, 23)}Z`;
  const parsed = new Date(ms);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== ms) return null;
  return { createdAt, id };
}

export interface RunRepository {
  /**
   * Inserts a `queued` run whose snapshot is `snapshot`, starting at its entry node, only while
   * that exact definition is the published one. The caller enqueues its job in the same
   * transaction (SAD 9a).
   */
  createQueued(run: NewRun): Promise<CreateRunOutcome>;
  /** Looks up a failed run's existing handler in the repository's workspace (REQ-238). */
  findFailureHandlerRunId(failureOf: string): Promise<string | null>;
  /** The child a parent's call_workflow step started, if any (REQ-285). */
  findChildRunId(parentRunId: string, stepSeq: number): Promise<string | null>;
  /**
   * `keyShare` holds the row against a delete until commit, as a re-run does for its original
   * (REQ-230): a retention purge then skips it, or, if the purge locked it first, this waits and
   * finds it gone (REQ-267, D-328).
   */
  load(
    runId: string,
    opts?: { readonly keyShare?: boolean; readonly forUpdate?: boolean },
  ): Promise<RunState | null>;
  /** Reads routing data and holds the source against a purge until the cursor commits (REQ-238). */
  loadFailureSource(runId: string): Promise<FailureSource | null>;
  /** A fenced checkpoint write; a terminal status also sets finished_at. */
  advance(lease: Lease, change: RunChange): Promise<void>;
  /** Read right after the fence, so the flag can't change before commit (SAD 9b). */
  cancelRequested(lease: Lease): Promise<boolean>;
  /**
   * Pins an AI route's version on the run, fenced like advance (REQ-416). A route already pinned
   * keeps its version: the first step to call it decides for the whole run.
   */
  pinRoute(lease: Lease, route: string, version: number): Promise<void>;
  /**
   * Pins the run's per-node models (REQ-289, D-1506) after the caller's fence, unless a pin is
   * already there, and returns the pin the run keeps. Throws LeaseLostError for a stale lease.
   */
  pinAiNodeModels(
    lease: Lease,
    models: Readonly<Record<string, string>>,
  ): Promise<Readonly<Record<string, string>>>;
  /**
   * The error a limit cancel records (REQ-234, D-381): from the reason the run's first cancel
   * request carried, or null for a person's cancel or none. The worker reads it after its fence,
   * the api after `requestCancel`, so both end the run alike.
   */
  limitCancelError(runId: string): Promise<LimitCancelError | null>;
  /**
   * Live runs past a limit and not yet asked to cancel (REQ-234): started more than their
   * `limits.timeout_seconds` ago, or still queued, never started, `queueTtlSeconds` after they
   * were created (0 turns that off). Oldest first, from after `after` when given, so a caller
   * can page past runs it could not cancel.
   */
  overLimits(query: {
    readonly queueTtlSeconds: number;
    readonly limit: number;
    readonly after?: OverLimitKey;
    /**
     * RELAY_INTAKE_HOLD (REQ-385): a run waiting on a hold isn't expired, and a released one's
     * TTL counts from its release. Absent: v1's statement.
     */
    readonly intakeHold?: true;
  }): Promise<readonly OverLimit[]>;
  /**
   * The api's flag path (SAD 9h). Takes the job row lock itself first (a no-op if the caller
   * already holds it), so the flag can't land between a worker's fence and its commit. Keeps the
   * first request time, so a second click changes nothing.
   */
  requestCancel(runId: string, reason?: CancelReason): Promise<CancelRequestOutcome>;
  /**
   * The api ends a run no worker holds (reject, and cancel of an unleased run): `cancelled` with
   * `error` and `finished_at`. Call after `jobs.lockForUpdate` and `jobs.endUnleased`, and only
   * once the caller has seen the job `parked`, or `ready` with no open `dispatching` row (that
   * case takes the flag path, SAD 9h). False when the run is already terminal or missing.
   */
  cancelUnleased(runId: string, error: RunError): Promise<boolean>;
  /**
   * Newest first by `(created_at, id)`, optionally for one workflow (REQ-077). Keyset, so a run
   * created while a client pages is neither skipped nor repeated. Throws DomainError
   * `invalid_argument` for a limit out of range or a malformed key.
   */
  listPage(query: RunPageQuery): Promise<RunPage>;
  /** Each listed run's step in `retry_wait`, by run id; runs without one are left out (REQ-369). */
  openRetries(runIds: readonly string[]): Promise<ReadonlyMap<string, OpenRetry>>;
  /** Each listed run's step counts, by run id; a run with no step row yet reads 0 of 0. */
  stepCounts(runIds: readonly string[]): Promise<ReadonlyMap<string, StepCounts>>;
  /**
   * When this workspace first acknowledged the run (REQ-372), null if nobody has. Read it after
   * `lockAcknowledgement`; a row from before that lock existed still counts, the earliest first.
   */
  acknowledgedAt(runId: string): Promise<Date | null>;
  /**
   * Serializes acknowledgements of one run until the transaction ends (REQ-372), so two at once
   * write one audit row. An advisory lock: it touches no table, so the D-037 order is unchanged.
   */
  lockAcknowledgement(runId: string): Promise<void>;
}

const TERMINAL: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

const jsonObject = z.record(z.string(), z.unknown());
const aiNodeModels = z.record(z.string(), z.string());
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
  'workspace_id',
  'secret_pins',
  'connection_pins',
  'route_pins',
  'triggered_by_user_id',
  'workflow_version',
  'rerun_of',
  'failure_of',
  'recovery_of',
  'recovery_failure_of',
  'recovery_continuation',
  'ai_node_models',
  'secret_binding',
  'runtime_limits',
] as const;

const secretPins = z.record(z.string(), z.number().int().min(1));
const failureSnapshot = z.object({ on_failure: onFailureSchema.optional() });
const failureError = runError.pick({ code: true, node_id: true }).nullable();
const failureFinishedAt = z.date().nullable();

function bad(runId: string, column: string, cause?: unknown): RepositoryError {
  return new RepositoryError('unexpected_row', `runs.${column} of ${runId} does not parse`, {
    cause,
  });
}

function parseRunError(id: string, value: unknown): RunError | null {
  if (value === null) return null;
  const parsed = runError.safeParse(value);
  if (!parsed.success) throw bad(id, 'error', parsed.error);
  const { node_id: nodeId, ...rest } = parsed.data;
  return nodeId === undefined ? rest : { ...rest, node_id: nodeId };
}

function parseAiNodeModels(id: string, value: unknown): Readonly<Record<string, string>> | null {
  if (value === null) return null;
  const parsed = aiNodeModels.safeParse(value);
  if (!parsed.success) throw bad(id, 'ai_node_models', parsed.error);
  return parsed.data;
}

export function toRunState(row: Pick<Selectable<RunsTable>, (typeof COLUMNS)[number]>): RunState {
  const snapshot = parseDefinition(row.definition_snapshot);
  if (!snapshot.ok) throw bad(row.id, 'definition_snapshot', snapshot.issues);
  const input = jsonObject.safeParse(row.input);
  if (!input.success) throw bad(row.id, 'input', input.error);
  const error = parseRunError(row.id, row.error);
  const pins = secretPins.safeParse(row.secret_pins);
  if (!pins.success) throw bad(row.id, 'secret_pins', pins.error);
  const connectionPins = secretPins.safeParse(row.connection_pins);
  if (!connectionPins.success) throw bad(row.id, 'connection_pins', connectionPins.error);
  const routePins = secretPins.safeParse(row.route_pins);
  if (!routePins.success) throw bad(row.id, 'route_pins', routePins.error);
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
    workspaceId: row.workspace_id,
    secretPins: pins.data,
    connectionPins: connectionPins.data,
    routePins: routePins.data,
    triggeredByUserId: row.triggered_by_user_id,
    workflowVersion: row.workflow_version,
    rerunOf: row.rerun_of,
    failureOf: row.recovery_failure_of ?? row.failure_of,
    ...(row.recovery_of == null ? {} : { recoveryOf: row.recovery_of }),
    ...(row.recovery_continuation == null
      ? {}
      : { recoveryContinuation: recoveryContinuation.parse(row.recovery_continuation) }),
    aiNodeModels: parseAiNodeModels(row.id, row.ai_node_models),
    ...(row.secret_binding == null
      ? {}
      : { secretBinding: parseSecretBinding(row.id, row.secret_binding) }),
    ...(row.runtime_limits == null
      ? {}
      : { runtimeLimits: parseRuntimeLimits(row.id, row.runtime_limits) }),
  };
}

function parseRuntimeLimits(id: string, value: unknown): RunRuntimeLimits {
  const parsed = runRuntimeLimitsSchema.safeParse(value);
  if (!parsed.success) throw bad(id, 'runtime_limits', parsed.error);
  return parsed.data;
}

function parseSecretBinding(id: string, value: unknown): SecretBinding {
  const parsed = secretBinding.safeParse(value);
  if (!parsed.success) throw bad(id, 'secret_binding', parsed.error);
  return parsed.data;
}

const ID_PREFIX = /^[A-Za-z0-9_-]{1,64}$/;
// The contract's BoundTime: microseconds at most and no year 0, so the cast can't fail.
const BOUND_TIME = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

export function checkRunFilter(f: RunListFilter): void {
  if (f.statuses?.length === 0)
    throw new DomainError('invalid_argument', 'statuses must not be empty');
  if (f.idPrefix !== undefined && !ID_PREFIX.test(f.idPrefix))
    throw new DomainError('invalid_argument', 'idPrefix must be 1 to 64 of A-Z a-z 0-9 _ -');
  for (const t of [f.createdFrom, f.createdTo])
    if (t !== undefined && (!BOUND_TIME.test(t) || Number.isNaN(Date.parse(t))))
      throw new DomainError('invalid_argument', 'created bound is not an RFC 3339 UTC time');
  if (
    f.minDurationMs !== undefined &&
    (!Number.isSafeInteger(f.minDurationMs) || f.minDurationMs < 1)
  )
    throw new DomainError('invalid_argument', 'minDurationMs must be a whole number over 0');
}

/**
 * The audit rows that acknowledge the outer `runs` row (REQ-372). The predicate is 0106's partial
 * index word for word, so the planner can serve the NOT EXISTS from it.
 */
const ACKNOWLEDGEMENTS_OF = sql`SELECT occurred_at FROM audit_events
  WHERE audit_events.workspace_id = runs.workspace_id AND audit_events.target_id = runs.id
    AND audit_events.area = 'runs' AND audit_events.action = 'acknowledged'
    AND audit_events.target_type = 'run' AND audit_events.outcome = 'success'`;

/** The outer `runs` row's step waiting to retry (REQ-369). */
const RETRY_WAIT_OF = sql`SELECT 1 FROM steps
  WHERE steps.run_id = runs.id AND steps.workspace_id = runs.workspace_id
    AND steps.status = 'retry_wait'`;

/**
 * The run list filters (REQ-225) as one condition, shared by the list and by bulk actions
 * (REQ-232) so both match exactly the same runs. Call `checkRunFilter` first. Each filter is
 * written so its index from 0010_run_list_filters.sql can serve it.
 */
export function runFilterWhere(
  eb: ExpressionBuilder<Database, 'runs'>,
  f: RunListFilter & { readonly workflowId?: string },
): Expression<SqlBool> {
  const parts: Expression<SqlBool>[] = [];
  if (f.workflowId !== undefined) parts.push(eb('workflow_id', '=', f.workflowId));
  if (f.statuses !== undefined) parts.push(eb('status', 'in', f.statuses));
  if (f.triggerType !== undefined) parts.push(eb('trigger_type', '=', f.triggerType));
  if (f.errorCode !== undefined)
    parts.push(eb('error', 'is not', null), eb(sql<string>`error->>'code'`, '=', f.errorCode));
  if (f.createdFrom !== undefined)
    parts.push(eb('created_at', '>=', sql<Date>`${f.createdFrom}::timestamptz`));
  if (f.createdTo !== undefined)
    parts.push(eb('created_at', '<', sql<Date>`${f.createdTo}::timestamptz`));
  // `_` is a LIKE wildcard and the only one ID_PREFIX lets through.
  if (f.idPrefix !== undefined)
    parts.push(eb(sql<string>`id COLLATE "C"`, 'like', `${f.idPrefix.replaceAll('_', '\\_')}%`));
  // An acknowledgement is an audit row, never a run column (REQ-372, D-1683).
  if (f.unacknowledged === true) parts.push(sql<SqlBool>`NOT EXISTS (${ACKNOWLEDGEMENTS_OF})`);
  // A retry_wait row is open, so steps_one_open_per_run serves the probe; a run that ended with
  // one left behind isn't retrying anything.
  if (f.retrying === true)
    parts.push(eb('status', '=', 'running'), sql<SqlBool>`EXISTS (${RETRY_WAIT_OF})`);
  // No index of its own: it rides the created_at keyset walk, and the console picks a
  // 24 hour window when its view is picked without one, so the scan stays inside it (D-2359).
  if (f.minDurationMs !== undefined)
    parts.push(
      sql<SqlBool>`finished_at - started_at >= make_interval(secs => ${f.minDurationMs}::double precision / 1000)`,
    );
  return eb.and(parts);
}

/** The snapshot's name; a snapshot without one is a bug in a writer, so the row throws. */
function snapshotName(id: string, name: string | null): string {
  if (name === null) throw bad(id, 'definition_snapshot');
  return name;
}

/** A key the next call would refuse would strand the client on this page, so fail here. */
function emittedKey(createdAt: string, id: string): RunPageKey {
  const key = toRunPageKey(createdAt, id);
  if (key === null)
    throw new RepositoryError('unexpected_row', `run ${id} has no valid page key (${createdAt})`);
  return key;
}

/**
 * With a scope, the api's reads and writes see only that workspace's runs, and a run starts
 * only from that workspace's workflow, in its workspace (REQ-210). The lease-fenced worker writes
 * go by run id and lease, and the composite keys keep a run's rows in its workspace.
 */
export function createRunRepository(db: Kysely<Database>, scope?: WorkspaceScope): RunRepository {
  const ws = scope?.workspaceId;
  const runInWorkspace = (eb: ExpressionBuilder<Database, 'runs'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);
  const workflowInWorkspace = (eb: ExpressionBuilder<Database, 'workflows'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);
  const jobInWorkspace = (eb: ExpressionBuilder<Database, 'jobs'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);
  const stepInWorkspace = (eb: ExpressionBuilder<Database, 'steps'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);

  async function findFailureHandlerRunId(failureOf: string): Promise<string | null> {
    const row = await db
      .selectFrom('runs')
      .select('id')
      .where('failure_of', '=', failureOf)
      .where(runInWorkspace)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  async function findChildRunId(parentRunId: string, stepSeq: number): Promise<string | null> {
    const row = await db
      .selectFrom('runs')
      .select('id')
      .where('parent_run_id', '=', parentRunId)
      .where('parent_step_seq', '=', stepSeq)
      .where(runInWorkspace)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  return {
    findFailureHandlerRunId,
    findChildRunId,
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
          'workspace_id',
          'secret_pins',
          'secret_binding',
          'connection_pins',
          'triggered_by_user_id',
          'workflow_version',
          'required_features',
          'scheduled_for',
          'rerun_of',
          'failure_of',
          'parent_run_id',
          'parent_step_seq',
          'call_depth',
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
              'workspace_id',
              sql<string>`${JSON.stringify(run.secretPins ?? {})}::jsonb`.as('secret_pins'),
              sql<
                string | null
              >`${run.secretBinding === undefined ? null : JSON.stringify(run.secretBinding)}::jsonb`.as(
                'secret_binding',
              ),
              sql<string>`${JSON.stringify(run.connectionPins ?? {})}::jsonb`.as('connection_pins'),
              sql<string | null>`${run.triggeredByUserId ?? null}`.as('triggered_by_user_id'),
              // A re-run of the original version pins that version; every other run takes the
              // serving one, which the WHERE below has just checked (REQ-230, D-326).
              run.pinVersion === true
                ? sql<number>`${run.workflowVersion}::integer`.as('workflow_version')
                : 'published_version as workflow_version',
              // What the claiming worker must declare (REQ-223b, D-313); '{}' for a v1-shaped run.
              withPinnedConnectionFeatures(
                requiredFeatures({
                  ...run,
                  ...(run.secretBinding === undefined
                    ? {}
                    : { secretAliases: run.secretBinding.aliases }),
                }),
                sql`${JSON.stringify(run.connectionPins ?? {})}::jsonb`,
                sql.ref('workflows.workspace_id'),
              ).as('required_features'),
              sql<Date | null>`${run.scheduledFor ?? null}::timestamptz`.as('scheduled_for'),
              sql<string | null>`${run.rerunOf ?? null}`.as('rerun_of'),
              sql<string | null>`${run.failureOf ?? null}`.as('failure_of'),
              sql<string | null>`${run.parent?.runId ?? null}`.as('parent_run_id'),
              sql<number | null>`${run.parent?.stepSeq ?? null}::integer`.as('parent_step_seq'),
              sql<number>`${run.parent?.depth ?? 0}::smallint`.as('call_depth'),
            ])
            .where('id', '=', run.workflowId)
            .where(workflowInWorkspace)
            .where('status', '=', 'published')
            .$if(run.pinVersion !== true, (qb) =>
              qb.where('published_version', '=', run.workflowVersion),
            )
            .$if(run.parent !== undefined, (qb) =>
              // As for a handler below: a second child never reaches the BEFORE INSERT trigger,
              // which would write a queued event for a run that never exists.
              qb.where((eb) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom('runs as child')
                      .select('child.id')
                      .where('child.parent_run_id', '=', run.parent?.runId ?? null)
                      .where('child.parent_step_seq', '=', run.parent?.stepSeq ?? null),
                  ),
                ),
              ),
            )
            .$if(run.failureOf !== undefined, (qb) =>
              qb
                // Skip a replay before the BEFORE INSERT trigger can write a queued event.
                .where((eb) =>
                  eb.not(
                    eb.exists(
                      eb
                        .selectFrom('runs as handler')
                        .select('handler.id')
                        .whereRef('handler.workspace_id', '=', 'workflows.workspace_id')
                        .where('handler.failure_of', '=', run.failureOf ?? null),
                    ),
                  ),
                )
                // A concurrent publish must settle before the serving version is checked.
                .forShare(),
            ),
        )
        // A second run for one schedule occurrence inserts nothing (REQ-233). Only a scheduled
        // insert names the arbiter, so manual and webhook runs never depend on that index.
        // One child per parent step (REQ-285): only a child insert names this arbiter.
        .$if(run.parent !== undefined, (qb) =>
          qb.onConflict((oc) =>
            oc
              .columns(['parent_run_id', 'parent_step_seq'])
              .where('parent_run_id', 'is not', null)
              .doNothing(),
          ),
        )
        .$if(run.scheduledFor !== undefined, (qb) =>
          qb.onConflict((oc) =>
            oc
              .columns(['workspace_id', 'workflow_id', 'scheduled_for'])
              .where('scheduled_for', 'is not', null)
              .doNothing(),
          ),
        )
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return { kind: 'created', run: toRunState(row) };
      if (run.scheduledFor !== undefined) {
        const taken = await db
          .selectFrom('runs')
          .select('id')
          .where('workflow_id', '=', run.workflowId)
          .where(sql<boolean>`scheduled_for = ${run.scheduledFor}::timestamptz`)
          .where(runInWorkspace)
          .executeTakeFirst();
        if (taken !== undefined) return { kind: 'duplicate', runId: taken.id };
      }
      if (run.parent !== undefined) {
        const taken = await findChildRunId(run.parent.runId, run.parent.stepSeq);
        if (taken !== null) return { kind: 'duplicate', runId: taken };
      }
      if (run.failureOf !== undefined) {
        const taken = await findFailureHandlerRunId(run.failureOf);
        if (taken !== null) return { kind: 'duplicate', runId: taken };
      }
      const wf = await db
        .selectFrom('workflows')
        .select('status')
        .where('id', '=', run.workflowId)
        .where(workflowInWorkspace)
        .executeTakeFirst();
      return wf?.status === 'published' ? { kind: 'changed' } : { kind: 'not_published' };
    },

    async load(runId, opts) {
      const q = db.selectFrom('runs').select(COLUMNS).where('id', '=', runId).where(runInWorkspace);
      const locked =
        opts?.forUpdate === true ? q.forUpdate() : opts?.keyShare === true ? q.forKeyShare() : q;
      const row = await locked.executeTakeFirst();
      return row === undefined ? null : toRunState(row);
    },

    async loadFailureSource(runId) {
      const row = await db
        .selectFrom('runs')
        .select(['trigger_type', 'definition_snapshot', 'error', 'finished_at', 'input'])
        .where('id', '=', runId)
        .where(runInWorkspace)
        .forKeyShare()
        .executeTakeFirst();
      if (row === undefined || row.trigger_type === FAILURE_TRIGGER) return null;
      const snapshot = failureSnapshot.safeParse(row.definition_snapshot);
      if (!snapshot.success) return { kind: 'malformed', column: 'definition_snapshot' };
      const handler = snapshot.data.on_failure;
      if (handler === undefined) return null;
      const error = failureError.safeParse(row.error);
      if (!error.success) return { kind: 'malformed', column: 'error' };
      const finishedAt = failureFinishedAt.safeParse(row.finished_at);
      if (!finishedAt.success) return { kind: 'malformed', column: 'finished_at' };
      const input = jsonObject.safeParse(row.input);
      // The run row is held by the key share above, so its steps can't be purged under this read.
      // Carried rows are left out: the source run they came from had its own handler undo them.
      // An output is only read back when it is small, so a run of big outputs never loads here.
      const steps = await db
        .selectFrom('steps')
        .select([
          'node_id',
          'step_seq',
          sql`CASE WHEN octet_length(output::text) <= ${FAILURE_OUTPUT_MAX_BYTES} THEN output END`.as(
            'output',
          ),
          sql<boolean>`coalesce(octet_length(output::text) > ${FAILURE_OUTPUT_MAX_BYTES}, false)`.as(
            'too_big',
          ),
        ])
        .distinctOn('node_id')
        .where('run_id', '=', runId)
        .where('status', '=', 'succeeded')
        .where('carried_from_run_id', 'is', null)
        .where(stepInWorkspace)
        .orderBy('node_id')
        .orderBy('step_seq', 'desc')
        .execute();
      // Ids sorted the same way wherever this runs, not by the database's collation.
      const succeeded = steps
        .map((r): FailureStep =>
          r.too_big
            ? { nodeId: r.node_id, stepSeq: r.step_seq, output: null, outputOmitted: true }
            : { nodeId: r.node_id, stepSeq: r.step_seq, output: r.output },
        )
        .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
      return {
        kind: 'routable',
        handlerId: handler.workflow_id,
        errorCode: error.data?.code,
        nodeId: error.data?.node_id,
        finishedAt: finishedAt.data,
        input: input.success ? input.data : null,
        succeeded,
      };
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

    async pinRoute(lease, route, version) {
      const res = await db
        .updateTable('runs')
        .set({
          route_pins: sql<string>`route_pins || jsonb_build_object(${route}::text, ${version}::int)`,
        })
        .where('id', '=', lease.runId)
        .where(sql<boolean>`NOT (route_pins ? ${route}::text)`)
        .where(leaseHeld(lease))
        .executeTakeFirst();
      // Nothing changed: either the route was pinned already, or the lease is gone.
      if (Number(res.numUpdatedRows) === 0) await requireLease(db, lease);
    },

    async cancelUnleased(runId, error) {
      const res = await db
        .updateTable('runs')
        .set({ status: 'cancelled', error: JSON.stringify(error), finished_at: sql<Date>`now()` })
        .where('id', '=', runId)
        .where(runInWorkspace)
        .where('status', 'not in', TERMINAL)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async requestCancel(runId, reason) {
      // Jobs first (D-067): waits out a checkpoint in progress.
      await db
        .selectFrom('jobs')
        .select('run_id')
        .where('run_id', '=', runId)
        .where(jobInWorkspace)
        .forUpdate()
        .execute();
      const res = await db
        .updateTable('runs')
        .set({
          cancel_requested_at: sql<Date>`coalesce(cancel_requested_at, now())`,
          // The first request's reason, like its time: both read the row as it was.
          cancel_reason: sql<CancelReason | null>`CASE WHEN cancel_requested_at IS NULL THEN ${reason ?? null}::text ELSE cancel_reason END`,
        })
        .where('id', '=', runId)
        .where(runInWorkspace)
        .where('status', 'not in', TERMINAL)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 1) return 'requested';
      const run = await db
        .selectFrom('runs')
        .select('id')
        .where('id', '=', runId)
        .where(runInWorkspace)
        .executeTakeFirst();
      return run === undefined ? 'not_found' : 'terminal';
    },

    async listPage(query) {
      const { limit, after } = query;
      if (!Number.isInteger(limit) || limit < 1 || limit > RUN_PAGE_MAX)
        throw new DomainError('invalid_argument', `limit must be 1 to ${String(RUN_PAGE_MAX)}`);
      checkRunFilter(query);
      if (after !== undefined && toRunPageKey(after.createdAt, after.id) === null)
        throw new DomainError('invalid_argument', 'malformed run page key');
      let q = db
        .selectFrom('runs')
        .select([
          'id',
          'workflow_id',
          'status',
          'trigger_type',
          'error',
          'created_at',
          'started_at',
          'finished_at',
          sql<string | null>`definition_snapshot->>'name'`.as('workflow_name'),
          sql<string>`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
            'created_key',
          ),
        ])
        .where(runInWorkspace)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        // One extra row says whether another page exists, so the last page's next is null.
        .limit(limit + 1);
      q = q.where((eb) => runFilterWhere(eb, query));
      if (after !== undefined)
        q = q.where(
          sql<boolean>`(created_at, id) < (${after.createdAt}::timestamptz, ${after.id})`,
        );
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        runs: page.map((row) => ({
          id: row.id,
          workflowId: row.workflow_id,
          workflowName: snapshotName(row.id, row.workflow_name),
          status: row.status,
          triggerType: row.trigger_type,
          error: parseRunError(row.id, row.error),
          createdAt: row.created_at,
          startedAt: row.started_at,
          finishedAt: row.finished_at,
        })),
        next:
          rows.length > limit && last !== undefined ? emittedKey(last.created_key, last.id) : null,
      };
    },

    async openRetries(runIds) {
      if (runIds.length === 0) return new Map();
      const rows = await db
        .selectFrom('steps')
        .select(['run_id', 'node_id', 'step_seq', 'attempt', 'next_attempt_at'])
        .where('run_id', 'in', runIds)
        .where('status', '=', 'retry_wait')
        .where(stepInWorkspace)
        .execute();
      return new Map(
        rows.map((row) => {
          // steps_retry_wait_has_time makes a null here a broken row.
          if (row.next_attempt_at === null) throw bad(row.run_id, 'next_attempt_at');
          return [
            row.run_id,
            {
              nodeId: row.node_id,
              stepSeq: row.step_seq,
              failedAttempts: row.attempt,
              nextAttemptAt: row.next_attempt_at,
            },
          ];
        }),
      );
    },

    async stepCounts(runIds) {
      if (runIds.length === 0) return new Map();
      // One grouped read per page, served by steps_run_seq_key (run_id, step_seq).
      const rows = await db
        .selectFrom('steps')
        .select([
          'run_id',
          sql<string>`count(*)`.as('total'),
          sql<string>`count(*) FILTER (WHERE status = 'succeeded')`.as('succeeded'),
        ])
        .where('run_id', 'in', runIds)
        .where(stepInWorkspace)
        .groupBy('run_id')
        .execute();
      const counts = new Map<string, StepCounts>(
        runIds.map((id) => [id, { total: 0, succeeded: 0 }]),
      );
      for (const row of rows)
        counts.set(row.run_id, { total: Number(row.total), succeeded: Number(row.succeeded) });
      return counts;
    },

    async acknowledgedAt(runId) {
      // Scoped through the run, so another workspace's run reads as never acknowledged.
      const row = await db
        .selectFrom('runs')
        .select(
          sql<Date | null>`(SELECT min(ack.occurred_at) FROM (${ACKNOWLEDGEMENTS_OF}) ack)`.as(
            'at',
          ),
        )
        .where('id', '=', runId)
        .where(runInWorkspace)
        .executeTakeFirst();
      return row?.at ?? null;
    },

    async lockAcknowledgement(runId) {
      // Run ids are unique across workspaces, so every caller on one run takes the same key.
      const key = `relay.run_ack:${runId}`;
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db);
    },

    async limitCancelError(runId) {
      const row = await db
        .selectFrom('runs')
        .select('cancel_reason')
        .where('id', '=', runId)
        .where(runInWorkspace)
        .executeTakeFirst();
      if (row === undefined) throw new RepositoryError('unexpected_row', `run ${runId} not found`);
      return row.cancel_reason === null ? null : CANCEL_REASON_ERRORS[row.cancel_reason];
    },

    async overLimits({ queueTtlSeconds, limit, after, intakeHold }) {
      // Live runs only (the status index), so the scan is the live set, not history. Compared as
      // numeric seconds, so no valid timeout can overflow a timestamp; the CASE keeps the cast
      // off anything that isn't a JSON number.
      const timeout = sql<string | null>`CASE
        WHEN jsonb_typeof(definition_snapshot -> 'limits' -> 'timeout_seconds') = 'number'
        THEN (definition_snapshot -> 'limits' ->> 'timeout_seconds')::numeric
      END`;
      const rows = await db
        .selectFrom('runs')
        .select([
          'id',
          'created_at',
          sql<CancelReason>`CASE WHEN started_at IS NULL THEN 'queue_ttl_expired' ELSE 'run_timeout' END`.as(
            'reason',
          ),
        ])
        .where(runInWorkspace)
        .where('status', 'in', ['queued', 'running', 'waiting_approval'])
        .where('cancel_requested_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb.and([
              eb('started_at', 'is not', null),
              eb(sql`extract(epoch FROM now() - started_at)`, '>=', timeout),
            ]),
            eb.and([
              eb(sql`${queueTtlSeconds}::integer`, '>', 0),
              eb('started_at', 'is', null),
              eb('status', '=', 'queued'),
              intakeHold === true
                ? eb.and([
                    // Literal state, so the partial held index matches (D-1760 C6).
                    sql<boolean>`NOT EXISTS (SELECT 1 FROM jobs hj WHERE hj.run_id = runs.id
                      AND hj.intake_held_at IS NOT NULL AND hj.state = 'parked')`,
                    eb(
                      sql`greatest(created_at, (SELECT rj.intake_released_at FROM jobs rj WHERE rj.run_id = runs.id))
                        + make_interval(secs => ${queueTtlSeconds}::integer)`,
                      '<=',
                      sql`now()`,
                    ),
                  ])
                : eb(
                    sql`created_at + make_interval(secs => ${queueTtlSeconds}::integer)`,
                    '<=',
                    sql`now()`,
                  ),
            ]),
          ]),
        )
        // Paged on the time as a JS Date holds it (milliseconds), so the key a caller passes back
        // compares exactly; the microseconds Postgres keeps would return the last row again.
        .$if(after !== undefined, (qb) =>
          qb.where(
            sql<boolean>`(date_trunc('milliseconds', created_at), id) > (${after?.createdAt ?? new Date(0)}::timestamptz, ${after?.runId ?? ''})`,
          ),
        )
        .orderBy(sql`date_trunc('milliseconds', created_at)`)
        .orderBy('id')
        .limit(limit)
        .execute();
      return rows.map((r) => ({ runId: r.id, createdAt: r.created_at, reason: r.reason }));
    },

    async pinAiNodeModels(lease, models) {
      const row = await db
        .updateTable('runs')
        .set({
          ai_node_models: sql`COALESCE(ai_node_models, ${JSON.stringify(models)}::jsonb)`,
        })
        .where('id', '=', lease.runId)
        .where(leaseHeld(lease))
        .returning('ai_node_models')
        .executeTakeFirst();
      if (row === undefined) {
        await requireLease(db, lease);
        throw new RepositoryError('unexpected_row', `run ${lease.runId} not found`);
      }
      return parseAiNodeModels(lease.runId, row.ai_node_models) ?? {};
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
