import { randomUUID } from 'node:crypto';
import type {
  HoldScope,
  Repositories,
  RunError,
  RunState,
  StepRecord,
  StepWrite,
  UnitOfWork,
} from '@relay/db';
import {
  AGENT_TOOL_STEP,
  agentMcpConnections,
  agentMessages,
  readAgentParams,
  decideRetry,
  DomainError,
  equalJitterMs,
  extensionRefusal,
  isNodeType,
  nodeConnectionRefs,
  nodeRetryPolicy,
  nodeSecretRefs,
  modelFor,
  modelNotAllowed,
  pinFor,
  type ModelPin,
  type NodeModels,
  planNextStep,
  resumeApproval,
  resumeDelay,
  resumeWaitEvent,
  routeVersionOf,
  type AiRoute,
  type Catalog,
  type GateRow,
  type Lease,
  type NodeExecutor,
  type ExtensionCatalog,
  type StepType,
  type OpenStep,
  type PlannedStep,
  type RequestSigning,
  type RetryPolicy,
  type StepHistoryEntry,
  type StepError,
  type StepResult,
  type TemplateScope,
  type TokenUsage,
  type WaitpointOutcome,
  isJsonObject,
  resumeCallWorkflow,
} from '@relay/engine';
import { withLogFields } from '../observability/log-context.js';
import type { WorkerMetrics } from '../observability/metrics.js';
import { annotateAttempt, inAttemptSpan, inClaimSpan } from '../observability/tracing.js';
import type { RunHandler, RunHandlerContext } from './run-handler.js';
import { redactInput } from './redact-input.js';
import { ledgerCalls } from './cost-calls.js';
import {
  attemptHold,
  budgetExceeded,
  planLimitReached,
  planLimitUnreadable,
  type AiBudgetHolds,
} from './budget-hold.js';
import type { ConnectionResolver } from './connection-resolver.js';
import type { SentToken } from './oauth2-tokens.js';
import type { AiKeyChoice, AiKeyPolicy } from './ai-key-policy.js';
import type { RunKeyResolver } from './run-key-resolver.js';
import type { SecretResolver } from './secret-resolver.js';

export type ExecutorRegistry = Readonly<Partial<Record<StepType, NodeExecutor>>>;

export interface StepServiceDeps {
  readonly uow: UnitOfWork<Repositories>;
  readonly catalog: Catalog;
  /** RELAY_EXT_CATALOG: extension node types the planner runs beside the pack's (REQ-497). */
  readonly extension?: ExtensionCatalog | null;
  readonly executors: ExecutorRegistry;
  /** ENGINE_MAX_STEPS_CEILING (D-082). */
  readonly stepCeiling: number;
  /** From HTTP_MAX_RETRIES, RETRY_BASE_MS and RETRY_CAP_MS (D-012, D-080). */
  readonly retry: RetryPolicy;
  /** Milliseconds since some fixed point, for attempt durations; injectable for tests. */
  readonly now?: () => number;
  /** A number in [0, 1) for retry jitter; injectable for tests. */
  readonly random?: () => number;
  /** Step, token and run-end metrics; absent in tests that don't read them. */
  readonly metrics?: StepMetrics;
  /** Resolves `{"$secret": ...}` references; present only with RELAY_SECRETS on (REQ-223). */
  readonly secrets?: SecretResolver;
  /** Fills `{"$connection": ...}` header values; present only with RELAY_CONNECTIONS on (REQ-460). */
  readonly connections?: ConnectionResolver;
  /** RELAY_ENFORCE_LIMITS: an AI step gets the run's remaining `max_ai_tokens` (REQ-234). */
  readonly enforceLimits?: boolean;
  /** RELAY_COST_LEDGER: each model call goes on the books in its result checkpoint (REQ-281). */
  readonly costLedger?: boolean;
  /**
   * RELAY_AI_BUDGETS: an AI step holds the most its attempt can cost against the workspace's
   * budgets before it calls the model, and fails ai_budget_exceeded when that doesn't fit (REQ-417).
   */
  readonly aiBudgets?: AiBudgetHolds;
  /**
   * Multi mode on a worker whose model key is real: a step that `aiKeys` puts on the operator's
   * key holds its most expensive outcome against the org plan's AI spend limit too, and fails
   * plan_limit_reached when that doesn't fit (REQ-752). Absent in single mode, which reads no plan.
   */
  readonly planAiSpend?: AiBudgetHolds;
  /**
   * Opens the workspace's run key for an `ai` node the snapshot's `ai_routes` names (REQ-416);
   * present only when this worker can open the secrets store.
   */
  readonly runKeys?: RunKeyResolver;
  /**
   * Multi mode on a worker with a real key: which key an unrouted model step may use (REQ-754).
   * Absent in single mode, where every step runs on the install's key as before.
   */
  readonly aiKeys?: AiKeyPolicy;
  /**
   * RELAY_AI_NODE_MODELS: per-node models and their allowlist (REQ-289). A run pins its
   * workflow's choices at its first claim and keeps them (D-1506).
   */
  readonly nodeModels?: NodeModels;
  /**
   * RELAY_RETRY_POLICIES: a failed attempt retries by the node retry policy its run pinned, read
   * in the result checkpoint; a node with none keeps `retry` (REQ-584).
   */
  readonly retryPolicies?: boolean;
}

export type StepMetrics = Pick<
  WorkerMetrics,
  | 'stepFinished'
  | 'attemptFailed'
  | 'retryScheduled'
  | 'aiFallback'
  | 'aiTokens'
  | 'aiSchemaFailure'
  | 'idempotentReplay'
  | 'runEnded'
>;

/** What the worker holds in memory between checkpoints; rebuilt from the database on every claim. */
interface Progress {
  readonly run: RunState;
  stepsExecuted: number;
  currentNodeId: string | null;
  openStep: OpenStep | null;
  /** What earlier attempts of the open row recorded, so a retry appends instead of replacing. */
  openPrior: Prior;
  readonly outputs: Record<string, { readonly output: unknown }>;
  /** Every succeeded row in step order: an agent node's loop is read from these (REQ-286). */
  readonly history: StepHistoryEntry[];
  /** The run's AI tokens so far: loaded with the run, then kept up to date by this claim. */
  aiTokensUsed: number;
  /** AI route name to the version the run pinned (REQ-416): loaded, then kept up to date. */
  readonly routePins: Record<string, number>;
}

/** Per-attempt history and token totals already stored on a step row (REQ-014, REQ-051). */
interface Prior {
  /** The row these belong to; null when no row is open. */
  readonly stepSeq: number | null;
  readonly attempts: readonly unknown[];
  readonly tokens: TokenUsage | null;
}

const NO_PRIOR: Prior = { stepSeq: null, attempts: [], tokens: null };

/**
 * Was the run ended (or its job handed back) by this checkpoint? Then the loop stops.
 * `aborted`: nothing was committed because the run's signal fired (drain, lost lease).
 */
type Checkpointed = { readonly done: boolean; readonly aborted?: true };

/** How a run-ending checkpoint ends the run when no cancel overrides it. */
interface RunEnding {
  readonly status: 'succeeded' | 'failed';
  readonly error: RunError | null;
  /** The refused node on a cap refusal (SAD 9g); null otherwise. */
  readonly currentNodeId: string | null;
  /** False on a snapshot mismatch: its open row may have been sent, so it never goes cancelled. */
  readonly honourCancel: boolean;
}

const CANCELLED = { code: 'cancelled', message: 'run cancelled' } as const satisfies RunError;

/** The error a cancelled run records, read under the same fence as the flag (D-381). */
async function cancelError(repos: Repositories, lease: Lease): Promise<RunError> {
  return (await repos.runs.limitCancelError(lease.runId)) ?? CANCELLED;
}

/**
 * Ends the run `cancelled` inside a checkpoint that already fenced and read the flag (SAD 9h):
 * any open row goes `cancelled`, the run records `error.code='cancelled'` (or the limit that
 * cancelled it, REQ-234), the job is done.
 */
async function endCancelled(
  repos: Repositories,
  lease: Lease,
  countStep: boolean,
  addTokens = 0,
  error?: RunError,
): Promise<void> {
  const err = error ?? (await cancelError(repos, lease));
  await repos.steps.closeOpen(lease, 'cancelled', err);
  // A cancel caught at a checkpoint closes the run's open waitpoint too, so no event lands late.
  await repos.waitpoints.closeOpen(lease);
  await repos.runs.advance(lease, {
    countStep,
    addTokens,
    status: 'cancelled',
    error: err,
    currentNodeId: null,
  });
  await repos.jobs.finish(lease);
}

/** What a result checkpoint did: `done` ends the loop, `inserted` counts the step (D-023). */
interface Committed {
  readonly done: boolean;
  readonly inserted: boolean;
}

/** The fields every result write shares. */
type BaseRow = Omit<StepWrite, 'status'>;

/** The delay parks in the job's run_at; resume_at is written once (REQ-010, SAD 9f). */
async function parkDelay(
  repos: Repositories,
  lease: Lease,
  planned: PlannedStep,
  base: BaseRow,
  delayMs: number,
): Promise<Committed> {
  const outcome = await repos.steps.write(lease, {
    ...base,
    status: 'waiting',
    resumeAfterMs: delayMs,
  });
  if (outcome !== 'inserted') {
    throw new DomainError('unreachable', `delay step ${String(planned.stepSeq)} parked twice`);
  }
  await repos.runs.advance(lease, { countStep: true });
  await repos.jobs.release(lease, delayMs);
  return { done: true, inserted: true };
}

/** One checkpoint: waiting step, pending approval, run waiting_approval, job parked (SAD 9d). */
async function parkApproval(
  repos: Repositories,
  lease: Lease,
  planned: PlannedStep,
  base: BaseRow,
  message: string,
): Promise<Committed> {
  const outcome = await repos.steps.write(lease, { ...base, status: 'waiting' });
  if (outcome !== 'inserted') {
    throw new DomainError('unreachable', `approval step ${String(planned.stepSeq)} parked twice`);
  }
  await repos.approvals.insertPending(lease, {
    id: `apr_${randomUUID()}`,
    nodeId: planned.node.id,
    stepSeq: planned.stepSeq,
    message,
  });
  await repos.runs.advance(lease, { countStep: true, status: 'waiting_approval' });
  await repos.jobs.park(lease);
  return { done: true, inserted: true };
}

/**
 * One checkpoint: waiting step, pending waitpoint, job due at the deadline (REQ-284). The run
 * stays `running`: the status set is the pack's, and a waiting event isn't a person's decision.
 */
async function parkWaitEvent(
  repos: Repositories,
  lease: Lease,
  planned: PlannedStep,
  base: BaseRow,
  wait: Extract<StepResult, { kind: 'wait_event' }>,
): Promise<Committed> {
  const outcome = await repos.steps.write(lease, {
    ...base,
    status: 'waiting',
    resumeAfterMs: wait.timeoutMs,
  });
  if (outcome !== 'inserted') {
    throw new DomainError('unreachable', `wait_event step ${String(planned.stepSeq)} parked twice`);
  }
  await repos.waitpoints.insertPending(lease, {
    id: `wpt_${randomUUID()}`,
    nodeId: planned.node.id,
    stepSeq: planned.stepSeq,
    event: wait.event,
    key: wait.key,
    timeoutMs: wait.timeoutMs,
    // A call_workflow step's request; the api's router starts the child from it (REQ-285).
    ...(wait.child === undefined ? {} : { child: wait.child }),
  });
  await repos.runs.advance(lease, { countStep: true });
  await repos.jobs.release(lease, wait.timeoutMs);
  return { done: true, inserted: true };
}

/** Records the output and moves to the next node; the last node ends the run (D-069). */
async function recordSuccess(
  repos: Repositories,
  lease: Lease,
  base: BaseRow,
  result: Extract<StepResult, { kind: 'succeeded' }>,
  spent: number,
): Promise<Committed> {
  const finished = result.next === null;
  const outcome = await repos.steps.write(lease, {
    ...base,
    status: 'succeeded',
    output: result.output,
    error: null,
  });
  await repos.runs.advance(lease, {
    addTokens: spent,
    countStep: outcome === 'inserted',
    currentNodeId: result.next,
    ...(finished ? { status: 'succeeded', error: null } : {}),
  });
  if (finished) await repos.jobs.finish(lease);
  return { done: finished, inserted: outcome === 'inserted' };
}

/**
 * Persisted, never slept: the row waits in retry_wait and the job is due again at the same
 * time, so any worker takes the next attempt with the same key (SAD 9b).
 */
async function scheduleRetry(
  repos: Repositories,
  lease: Lease,
  base: BaseRow,
  error: StepError,
  delayMs: number,
  spent: number,
): Promise<Committed> {
  const outcome = await repos.steps.write(lease, {
    ...base,
    status: 'retry_wait',
    error,
    nextAttemptAfterMs: delayMs,
  });
  await repos.runs.advance(lease, {
    addTokens: spent,
    countStep: outcome === 'inserted',
  });
  await repos.jobs.release(lease, delayMs);
  return { done: true, inserted: outcome === 'inserted' };
}

async function failRun(
  repos: Repositories,
  lease: Lease,
  base: BaseRow,
  error: StepError,
  runError: RunError,
  spent: number,
): Promise<Committed> {
  const outcome = await repos.steps.write(lease, { ...base, status: 'failed', error });
  await repos.runs.advance(lease, {
    addTokens: spent,
    countStep: outcome === 'inserted',
    status: 'failed',
    error: runError,
  });
  await repos.jobs.finish(lease);
  return { done: true, inserted: outcome === 'inserted' };
}

/** How a result is recorded when the run is cancelled at its checkpoint. */
function cancelledRow(
  result: StepResult,
  error: RunError,
): Pick<StepWrite, 'status' | 'output' | 'error'> {
  switch (result.kind) {
    case 'succeeded':
      return { status: 'succeeded', output: result.output, error: null };
    case 'failed':
      return { status: 'failed', error: result.error };
    case 'wait_until':
    case 'wait_approval':
    case 'wait_event':
      return { status: 'cancelled', error };
  }
}

/**
 * Drives one claimed run step by step (SAD 9b, CODING_STANDARDS 15.3). Every checkpoint is one
 * fenced transaction; no transaction is open across an executor call.
 */
export function createStepService(deps: StepServiceDeps): { readonly runHandler: RunHandler } {
  // Extension node types the org plan can leave out (REQ-765); the pack's types are always on.
  const extensionTypes: ReadonlySet<string> = new Set(deps.extension?.nodeTypes ?? []);
  const { uow, catalog, executors, stepCeiling } = deps;

  function runEnded(
    ctx: RunHandlerContext,
    status: 'succeeded' | 'failed' | 'cancelled',
    errorCode?: string,
  ): void {
    logRunEnded(ctx, status, errorCode);
    deps.metrics?.runEnded(status);
  }
  const now = deps.now ?? (() => performance.now());
  const random = deps.random ?? Math.random;

  async function load(runId: string): Promise<Progress> {
    const loaded = await uow.transaction(async (repos) => ({
      ok: true,
      run: await repos.runs.load(runId),
      steps: await repos.steps.listForRun(runId),
      open: await repos.steps.findOpen(runId),
    }));
    if (loaded.run === null)
      throw new DomainError('unreachable', `claimed run ${runId} is missing`);
    return {
      run: loaded.run,
      stepsExecuted: loaded.run.stepsExecuted,
      currentNodeId: loaded.run.currentNodeId,
      openStep: loaded.open === null ? null : toOpenStep(loaded.open),
      openPrior: priorOf(loaded.steps, loaded.open?.stepSeq),
      outputs: outputsOf(loaded.steps),
      history: historyOf(loaded.steps),
      aiTokensUsed: loaded.run.aiTokensUsed,
      // Every lookup checks own keys, so a plain copy is safe even for a route named `constructor`.
      routePins: { ...(loaded.run.routePins ?? {}) },
    };
  }

  /**
   * The approval bound to the guarded ai step being resumed, read only under
   * `guards.ai_input: require_approval` (REQ-499 part two, D-1197). A step with no open row
   * can't have one yet, so a fresh step skips the read.
   */
  async function guardApprovalRead(p: Progress): Promise<{ guardApproval?: GateRow | null }> {
    const open = p.openStep;
    if (p.run.snapshot.guards?.ai_input !== 'require_approval' || open?.nodeType !== 'ai') {
      return {};
    }
    const stepSeq = open.stepSeq;
    const row = await uow.transaction(async (repos) => ({
      ok: true,
      row: await repos.approvals.atStep(p.run.id, stepSeq),
    }));
    return {
      guardApproval:
        row.row === null
          ? null
          : {
              approvalId: row.row.id,
              runId: row.row.runId,
              nodeId: row.row.nodeId,
              stepSeq: row.row.stepSeq,
              status: row.row.status,
            },
    };
  }

  /**
   * The approval bound to an open agent tool call (REQ-286, D-1474): parked for it, or already
   * past it and being re-sent or retried under the same key. Bound to the row's own step_seq, so
   * no other approval in the run counts. A fresh call has no row, so it has no approval yet.
   */
  async function toolApprovalRead(p: Progress): Promise<{ toolApproval?: GateRow | null }> {
    const open = p.openStep;
    if (open?.nodeType !== AGENT_TOOL_STEP) return {};
    const stepSeq = open.stepSeq;
    const read = await uow.transaction(async (repos) => ({
      ok: true,
      row: await repos.approvals.atStep(p.run.id, stepSeq),
    }));
    return {
      toolApproval:
        read.row === null
          ? null
          : {
              approvalId: read.row.id,
              runId: read.row.runId,
              nodeId: read.row.nodeId,
              stepSeq: read.row.stepSeq,
              status: read.row.status,
            },
    };
  }

  /**
   * The pinned `read_only_tools` of an agent's MCP connections (REQ-470), read only while the run
   * sits on an agent that lists MCP tools. Without a resolver nothing is read, so every MCP call
   * waits for approval (and the materialize step later refuses to send it).
   */
  async function mcpReadOnlyRead(p: Progress): Promise<{ mcpReadOnly?: Record<string, string[]> }> {
    const nodeId = p.currentNodeId;
    if (nodeId === null || deps.connections === undefined) return {};
    const node = p.run.snapshot.nodes.find((n) => n.id === nodeId);
    if (node?.type !== 'agent') return {};
    const names = agentMcpConnections(node.params ?? {});
    if (names.length === 0) return {};
    return { mcpReadOnly: await deps.connections.mcpReadOnly(p.run, names) };
  }

  /** The two gate reads, only when the next node needs them (D-081). */
  async function gateReads(
    p: Progress,
  ): Promise<{ latestGate: GateRow | null; lastSensitiveStepSeq: number | null }> {
    const nodeId = p.openStep === null ? p.currentNodeId : null;
    const node = nodeId === null ? undefined : p.run.snapshot.nodes.find((n) => n.id === nodeId);
    if (node === undefined || !isNodeType(node.type) || !catalog.node(node.type).requiresApproval) {
      return { latestGate: null, lastSensitiveStepSeq: null };
    }
    const sensitive = catalog.nodeTypes.filter((t) => catalog.node(t).requiresApproval);
    const before = p.stepsExecuted + 1;
    const reads = await uow.transaction(async (repos) => ({
      ok: true,
      gate: await repos.approvals.latestGateBefore(p.run.id, before),
      last: await repos.steps.latestSensitiveStepBefore(p.run.id, before, sensitive),
    }));
    return {
      latestGate:
        reads.gate === null
          ? null
          : {
              approvalId: reads.gate.id,
              runId: reads.gate.runId,
              nodeId: reads.gate.nodeId,
              stepSeq: reads.gate.stepSeq,
              status: reads.gate.status,
            },
      lastSensitiveStepSeq: reads.last,
    };
  }

  /** Ends the run in one final checkpoint: open row closed, run terminal, job done. */
  function endRun(lease: Lease, ctx: RunHandlerContext, end: RunEnding): Promise<Checkpointed> {
    return ctx
      .exclusive(
        () =>
          uow.transaction(async (repos) => {
            await repos.jobs.fence(lease);
            if (end.honourCancel && (await repos.runs.cancelRequested(lease))) {
              await endCancelled(repos, lease, false);
              return { ok: true, done: true, ended: 'cancelled' as const };
            }
            if (end.status === 'failed' && end.error !== null) {
              await repos.steps.closeOpen(lease, 'failed', {
                code: end.error.code,
                message: end.error.message,
              });
            }
            // An ended run waits for nothing: a later delivery must find no pending waitpoint.
            await repos.waitpoints.closeOpen(lease);
            await repos.runs.advance(lease, {
              status: end.status,
              error: end.error,
              currentNodeId: end.currentNodeId,
            });
            await repos.jobs.finish(lease);
            return { ok: true, done: true, ended: end.status };
          }),
        { final: true },
      )
      .then(({ ended }) => {
        runEnded(ctx, ended, end.error?.code);
        return { done: true };
      });
  }

  /** A cancel seen before a node with no dispatching checkpoint: the node never runs (SAD 9h). */
  async function cancelBeforeExecute(
    lease: Lease,
    ctx: RunHandlerContext,
  ): Promise<Checkpointed | null> {
    // A plain read is enough: nothing clears the flag, and only this worker ends a leased run.
    const read = await uow.transaction(async (repos) => ({
      ok: true,
      requested: await repos.runs.cancelRequested(lease),
    }));
    if (!read.requested) return null;
    const ended = await ctx.exclusive(
      () =>
        uow.transaction(async (repos) => {
          await repos.jobs.fence(lease);
          await endCancelled(repos, lease, false);
          return { ok: true, done: true };
        }),
      { final: true },
    );
    runEnded(ctx, 'cancelled');
    return ended;
  }

  /**
   * Holds the most the AI attempt can cost against the run's budgets, in its own fenced
   * transaction before the call (REQ-417). The refusal, if any, is the step's result.
   */
  async function holdBudget(
    lease: Lease,
    ctx: RunHandlerContext,
    planned: PlannedStep,
    attempt: number,
    settings: AiBudgetHolds,
    scope: HoldScope,
    routed: boolean,
  ): Promise<StepResult | null> {
    const req = attemptHold(holdInput(planned), settings, lease.leaseMs, {
      stepSeq: planned.stepSeq,
      attempt,
      routed,
    });
    const res = await ctx.exclusive(() =>
      uow.transaction(async (repos) => {
        await repos.jobs.fence(lease);
        return { ok: true, outcome: await repos.aiBudgetHolds.hold(lease, req, scope) };
      }),
    );
    if (res.outcome.kind === 'held') return null;
    if (res.outcome.kind === 'plan_unreadable') {
      ctx.log.error('plan ai spend limit is not a whole number');
      return planLimitUnreadable();
    }
    if (res.outcome.kind === 'plan_exceeded') {
      ctx.log.warn({ hold_micros: res.outcome.holdMicros }, 'plan ai spend limit reached');
      return planLimitReached(res.outcome);
    }
    ctx.log.warn(
      { budget_scope: res.outcome.scope, hold_micros: res.outcome.holdMicros },
      'ai budget exceeded',
    );
    return budgetExceeded(res.outcome);
  }

  /** Checkpoint 1 of a side effect: the dispatching row and its key commit before any call (D-022). */
  function persistDispatch(
    lease: Lease,
    ctx: RunHandlerContext,
    p: Progress,
    planned: PlannedStep,
    attempt: number,
  ): Promise<Checkpointed> {
    const dispatch = async (): Promise<Checkpointed> => {
      const res = await uow.transaction(async (repos) => {
        await repos.jobs.fence(lease);
        // A cancel seen here means the call is never sent (REQ-059).
        if (await repos.runs.cancelRequested(lease)) {
          await endCancelled(repos, lease, false);
          return { ok: true, cancelled: true, inserted: false };
        }
        const outcome = await repos.steps.write(lease, {
          stepSeq: planned.stepSeq,
          nodeId: planned.node.id,
          nodeType: planned.nodeType,
          status: 'dispatching',
          attempt,
          idempotencyKey: planned.idempotencyKey,
          resolvedInput: redactInput(planned.input),
        });
        await repos.runs.advance(lease, { countStep: outcome === 'inserted' });
        return { ok: true, cancelled: false, inserted: outcome === 'inserted' };
      });
      if (res.cancelled) {
        runEnded(ctx, 'cancelled');
        return { done: true };
      }
      if (res.inserted) p.stepsExecuted += 1;
      p.openStep = {
        stepSeq: planned.stepSeq,
        nodeId: planned.node.id,
        nodeType: planned.nodeType,
        status: 'dispatching',
        idempotencyKey: planned.idempotencyKey,
        attempt,
      };
      return { done: false };
    };
    return ctx.exclusive(dispatch, { final: (r) => r.done });
  }

  /** The result checkpoint: records the attempt and moves the run on, or ends it. */
  async function commitResult(
    lease: Lease,
    ctx: RunHandlerContext,
    p: Progress,
    planned: PlannedStep,
    result: StepResult,
    attempt: number,
    /** Null when no executor ran: a resumed wait, or a result the planner decided. */
    elapsedMs: number | null,
    dispatchProvedNoEffect = false,
    /** Multi mode: the key the attempt's calls ran on, when the policy chose one (REQ-754). */
    aiKey?: 'operator' | 'mock',
  ): Promise<Checkpointed> {
    // Only the open row of this step_seq carries earlier attempts; a fresh step starts empty.
    const prior = p.openPrior.stepSeq === planned.stepSeq ? p.openPrior : NO_PRIOR;
    // This attempt's tokens only: earlier attempts already added theirs to the run (REQ-014).
    const spent = tokenTotal(result);
    const base = {
      stepSeq: planned.stepSeq,
      nodeId: planned.node.id,
      nodeType: planned.nodeType,
      attempt,
      idempotencyKey: planned.idempotencyKey,
      resolvedInput: redactInput(planned.input),
      elapsedMs: elapsedMs ?? 0,
      ...usageOf(prior, result),
      ...(dispatchProvedNoEffect ? { dispatchProvedNoEffect } : {}),
    };
    // Jitter is drawn outside the transaction, so a 40P01 retry of the callback reuses it.
    const unit = random();
    // Decided in the checkpoint: a node policy is read under the fence, so the decision is the
    // one the committed transaction made.
    const retryDelay = async (repos: Repositories): Promise<number | null> => {
      if (result.kind !== 'failed') return null;
      const pinned =
        deps.retryPolicies === true
          ? await repos.retryPolicies.pinnedFor(lease.runId, planned.node.id)
          : null;
      const decision = decideRetry(
        result,
        attempt,
        pinned === null ? deps.retry : nodeRetryPolicy(pinned),
      );
      return decision.kind === 'retry' ? equalJitterMs(decision.baseDelayMs, unit) : null;
    };

    const checkpoint = (repos: Repositories, retryDelayMs: number | null): Promise<Committed> =>
      result.kind === 'wait_until'
        ? parkDelay(repos, lease, planned, base, result.delayMs)
        : result.kind === 'wait_approval'
          ? parkApproval(repos, lease, planned, base, result.message)
          : result.kind === 'wait_event'
            ? parkWaitEvent(repos, lease, planned, base, result)
            : result.kind === 'succeeded'
              ? recordSuccess(repos, lease, base, result, spent)
              : retryDelayMs !== null
                ? scheduleRetry(repos, lease, base, result.error, retryDelayMs, spent)
                : failRun(
                    repos,
                    lease,
                    base,
                    result.error,
                    toRunError(result.error, planned.node.id),
                    spent,
                  );

    // A tenant-mock call spends nothing, so it is never booked: no AI spend, budget or meter
    // counts it, whatever ai_prices says of the model it names (REQ-754, D-2186).
    const calls =
      deps.costLedger === true && aiKey !== 'mock'
        ? ledgerCalls(
            { stepSeq: planned.stepSeq, nodeId: planned.node.id },
            attempt,
            result,
            aiKey === 'operator',
          )
        : [];

    const holds =
      (deps.aiBudgets !== undefined || deps.planAiSpend !== undefined) && isModelStep(planned);
    const pin = routePinOf(p, planned, result);
    const res = await ctx.exclusive(
      () =>
        uow.transaction(async (repos) => {
          await repos.jobs.fence(lease);
          // The first answer from a route decides its version for the rest of the run (REQ-416).
          if (pin !== undefined) await repos.runs.pinRoute(lease, pin.route, pin.version);
          // Read right after the fence (SAD 9h): the attempt is recorded as it ended, then the run
          // ends cancelled; a wait never parks and a failure never retries.
          const cancelled = await repos.runs.cancelRequested(lease);
          // Booked on both paths, in the transaction that adds the tokens to the run.
          if (calls.length > 0) await repos.costLedger.record(lease, calls);
          // The real cost is on the books now, so the attempt's hold stops counting (REQ-417).
          if (holds) await repos.aiBudgetHolds.release(lease, planned.stepSeq, attempt);
          if (cancelled) {
            const err = await cancelError(repos, lease);
            const outcome = await repos.steps.write(lease, {
              ...base,
              ...cancelledRow(result, err),
            });
            await endCancelled(repos, lease, outcome === 'inserted', spent, err);
            return {
              ok: true,
              done: true,
              inserted: outcome === 'inserted',
              cancelled: true,
              retryDelayMs: null,
            };
          }
          const retryDelayMs = await retryDelay(repos);
          return {
            ok: true,
            cancelled: false,
            retryDelayMs,
            ...(await checkpoint(repos, retryDelayMs)),
          };
        }),
      { final: (r) => r.done },
    );
    if (res.inserted) p.stepsExecuted += 1;
    p.aiTokensUsed += spent;
    if (pin !== undefined) p.routePins[pin.route] = pin.version;
    const elapsed = elapsedMs === null ? {} : { elapsed_ms: Math.round(elapsedMs) };
    if (res.cancelled) runEnded(ctx, 'cancelled');
    else if (result.kind !== 'failed') {
      // `waiting` is the row's status for both pauses, as the trace API shows it.
      const status = result.kind === 'succeeded' ? 'succeeded' : 'waiting';
      ctx.log.info({ status, ...elapsed }, 'step committed');
      if (result.kind === 'succeeded' && result.next === null) runEnded(ctx, 'succeeded');
    } else if (res.retryDelayMs !== null) {
      ctx.log.warn(
        { error_code: result.error.code, ...elapsed, retry_in_ms: res.retryDelayMs },
        'step retry scheduled',
      );
    } else {
      runEnded(ctx, 'failed', result.error.code);
    }
    annotateAttempt(result, res.cancelled);
    recordMetrics(deps.metrics, planned.nodeType, result, elapsedMs, {
      retried: res.retryDelayMs !== null && !res.cancelled,
    });
    if (!res.done && result.kind === 'succeeded') {
      p.currentNodeId = result.next;
      p.openStep = null;
      p.openPrior = NO_PRIOR;
      p.outputs[planned.node.id] = { output: result.output };
      p.history.push({
        stepSeq: planned.stepSeq,
        nodeId: planned.node.id,
        nodeType: planned.nodeType,
        output: result.output,
      });
    }
    return { done: res.done };
  }

  async function execute(
    p: Progress,
    planned: PlannedStep,
    attempt: number,
    ctx: RunHandlerContext,
    /** Multi mode: the key an unrouted model step was given before its hold (REQ-754). */
    keyChoice?: Exclude<AiKeyChoice, { kind: 'refused' | 'install' }>,
  ): Promise<{ result: StepResult; elapsedMs: number | null; blockedBeforeExecutor?: true }> {
    if (planned.result !== undefined) return { result: planned.result, elapsedMs: null };
    const executor = executors[planned.nodeType];
    if (executor === undefined) {
      throw new DomainError('unreachable', `no executor for node type ${planned.nodeType}`);
    }
    const started = now();
    // Secret values go into this copy of the input only, just before the call; every stored
    // copy (resolved_input, the trace) keeps the references (REQ-223).
    let toRun = planned;
    if (deps.secrets !== undefined) {
      const materialized = await deps.secrets.materialize(p.run, planned);
      if (!materialized.ok)
        return {
          result: materialized.result,
          elapsedMs: Math.max(0, now() - started),
          blockedBeforeExecutor: true,
        };
      toRun = { ...planned, input: materialized.input };
    } else if (
      Object.keys(p.run.secretPins).length > 0 &&
      nodeSecretRefs(planned.node).length > 0
    ) {
      // The api pinned secrets but this worker can't open them (RELAY_SECRETS off here, a
      // rolling deploy or a config slip): retry rather than send the references as literals.
      return {
        result: {
          kind: 'failed',
          class: 'transient',
          error: {
            code: 'secret_unavailable',
            message: 'this worker runs with RELAY_SECRETS off and cannot open the pinned secrets',
          },
        },
        elapsedMs: Math.max(0, now() - started),
        blockedBeforeExecutor: true,
      };
    }
    // Connection credentials go in the same way, after any secrets (REQ-460).
    const withSecrets = toRun;
    let signing: RequestSigning | undefined;
    let sent: readonly SentToken[] = [];
    if (deps.connections !== undefined) {
      const materialized = await deps.connections.materialize(p.run, toRun, ctx.signal);
      if (!materialized.ok)
        return {
          result: materialized.result,
          elapsedMs: Math.max(0, now() - started),
          blockedBeforeExecutor: true,
        };
      toRun = { ...toRun, input: materialized.input };
      signing = materialized.signing;
      sent = materialized.sent ?? [];
    } else if (
      Object.keys(p.run.connectionPins ?? {}).length > 0 &&
      nodeConnectionRefs(planned.node).length > 0
    ) {
      // Pinned by the api but this worker can't open them: retry rather than send references.
      return {
        result: {
          kind: 'failed',
          class: 'transient',
          error: {
            code: 'secret_unavailable',
            message:
              'this worker runs with RELAY_CONNECTIONS off and cannot open the pinned connections',
          },
        },
        elapsedMs: Math.max(0, now() - started),
        blockedBeforeExecutor: true,
      };
    }
    // A routed ai step calls its workspace's route with the workspace's run key (REQ-416).
    const routeName = routeOf(p.run, planned);
    let aiRoute: AiRoute | undefined;
    if (routeName !== undefined) {
      if (deps.runKeys === undefined) {
        // This worker can't open the secrets store: retry rather than call with its own key.
        return {
          result: {
            kind: 'failed',
            class: 'transient',
            error: {
              code: 'secret_unavailable',
              message: 'this worker runs with RELAY_SECRETS off and cannot open the run key',
            },
          },
          elapsedMs: Math.max(0, now() - started),
          blockedBeforeExecutor: true,
        };
      }
      const opened = await deps.runKeys.open(p.run.workspaceId);
      if (!opened.ok) {
        return {
          result: opened.result,
          elapsedMs: Math.max(0, now() - started),
          blockedBeforeExecutor: true,
        };
      }
      const pinned = Object.hasOwn(p.routePins, routeName) ? p.routePins[routeName] : undefined;
      aiRoute = {
        name: routeName,
        apiKey: opened.apiKey,
        ...(pinned === undefined ? {} : { version: pinned }),
      };
    }
    // Anything other than a StepResult (a thrown non-upstream error) is a runner bug (D-059).
    const cap = p.run.snapshot.limits.max_ai_tokens;
    const budget =
      deps.enforceLimits === true && isModelStep(planned) && cap !== undefined
        ? { aiTokensLeft: Math.max(0, cap - p.aiTokensUsed) }
        : {};
    const trace = p.run.traceId === null ? {} : { traceId: p.run.traceId };
    const options = {
      attempt,
      signal: ctx.signal,
      ...budget,
      ...trace,
      // A seeded code step's clock: fixed per run, so every attempt and reclaim reads the same.
      runCreatedAtMs: p.run.createdAt.getTime(),
      ...(p.run.runtimeLimits === undefined ? {} : { runtimeLimits: p.run.runtimeLimits }),
      ...(aiRoute === undefined ? {} : { aiRoute }),
      ...(keyChoice?.kind === 'mock' ? { aiProvider: keyChoice.provider } : {}),
      ...(p.run.snapshot.ai_cache === true ? { aiCache: true } : {}),
      ...(deps.nodeModels === undefined ? {} : { nodeModels: pinnedModels(p) }),
      workspaceId: p.run.workspaceId,
    };
    const first = await executor.execute(toRun, {
      ...options,
      ...(signing === undefined ? {} : { signing }),
    });
    const elapsed = () => Math.max(0, now() - started);
    // REQ-466 part three: a 401 to an OAuth2 token usually means the provider revoked it early.
    // Make the token due, get a new one and send once more, with the same idempotency key: a
    // target that refused the credential did nothing. A second 401 stands. A stopped attempt
    // sends nothing more; its dispatching row is re-sent by whoever takes the job.
    const connections = deps.connections;
    if (connections === undefined || sent.length === 0 || !unauthorized(first) || isAborted(ctx))
      return { result: first, elapsedMs: elapsed() };
    ctx.log.info('step target refused its OAuth2 token; refreshing it and sending once more');
    try {
      await connections.rejected(p.run, sent);
    } catch (err) {
      // The first answer stands; the token is refreshed at its own time instead.
      ctx.log.warn({ err }, 'could not mark the refused OAuth2 token due');
      return { result: first, elapsedMs: elapsed() };
    }
    const again = await connections.materialize(p.run, withSecrets, ctx.signal);
    // Nothing new to send: the same refused header came back (a grant with no refresh token, or
    // a provider that hands out its cached token again). Compared in memory only, never logged.
    if (again.ok && sameHeaders(toRun.input, again.input))
      return { result: first, elapsedMs: elapsed() };
    if (isAborted(ctx)) return { result: first, elapsedMs: elapsed() };
    const second = again.ok
      ? await executor.execute(
          { ...withSecrets, input: again.input },
          { ...options, ...(again.signing === undefined ? {} : { signing: again.signing }) },
        )
      : again.result;
    // The first send's record stays in the step's history: two calls went out with this key.
    return { result: withEarlierCalls(first, second), elapsedMs: elapsed() };
  }

  /** The result of a waiting row whose wait is over (SAD 9b resume table). */
  async function resumeWaiting(planned: PlannedStep): Promise<StepResult> {
    if (planned.nodeType === 'delay') return resumeDelay(planned);
    if (planned.nodeType !== 'approval') {
      throw new DomainError('unreachable', `a ${planned.nodeType} row can't be waiting`);
    }
    const read = await uow.transaction(async (repos) => {
      const gate = await repos.approvals.latestGateBefore(planned.runId, planned.stepSeq + 1);
      return { ok: true, gate, row: gate === null ? null : await repos.approvals.get(gate.id) };
    });
    if (read.gate === null || read.row === null) {
      throw new DomainError('unreachable', `approval step ${String(planned.stepSeq)} has no row`);
    }
    // Throws unless it's this run's approved row at this step_seq; reject never requeues.
    return resumeApproval(
      planned,
      {
        approvalId: read.gate.id,
        runId: read.gate.runId,
        nodeId: read.gate.nodeId,
        stepSeq: read.gate.stepSeq,
        status: read.gate.status,
      },
      { decidedBy: decidedByOf(read.row.decidedBy, planned.stepSeq) },
    );
  }

  /** One planner decision and the checkpoints it needs. */
  async function step(lease: Lease, ctx: RunHandlerContext, p: Progress): Promise<Checkpointed> {
    const outcome = planNextStep({
      runId: p.run.id,
      definition: p.run.snapshot,
      catalog,
      extension: deps.extension ?? null,
      stepsExecuted: p.stepsExecuted,
      currentNodeId: p.currentNodeId,
      openStep: p.openStep,
      scope: scopeOf(p),
      stepCeiling,
      ...(p.run.runtimeLimits?.agent_turns == null
        ? {}
        : { agentTurnCap: p.run.runtimeLimits.agent_turns }),
      ...(await gateReads(p)),
      ...(await guardApprovalRead(p)),
      ...(await toolApprovalRead(p)),
      ...(await mcpReadOnlyRead(p)),
      history: p.history,
      ...(p.run.recoveryContinuation == null
        ? {}
        : { recoveryContinuation: p.run.recoveryContinuation }),
    });
    switch (outcome.kind) {
      case 'finished':
        return endRun(lease, ctx, {
          status: 'succeeded',
          error: null,
          currentNodeId: null,
          honourCancel: true,
        });
      case 'cap_exceeded':
        // A cap refusal allocates no step_seq and writes no row (D-057).
        return endRun(lease, ctx, {
          status: 'failed',
          error: toRunError(outcome.error, outcome.nodeId),
          currentNodeId: outcome.nodeId,
          honourCancel: true,
        });
      case 'snapshot_mismatch':
        return endRun(lease, ctx, {
          status: 'failed',
          error: toRunError(outcome.error, p.openStep?.nodeId),
          currentNodeId: null,
          honourCancel: false,
        });
      case 'step':
      case 'resume': {
        const { planned } = outcome;
        const open = outcome.kind === 'resume' ? outcome.open : null;
        // A waiting row resumes as its own attempt. A dispatching row is re-sent as the same
        // attempt; retry_wait starts the next one.
        const attempt =
          open === null ? 1 : open.status === 'retry_wait' ? open.attempt + 1 : open.attempt;
        return withLogFields({ step_seq: planned.stepSeq }, () =>
          inAttemptSpan({ nodeType: planned.nodeType, stepSeq: planned.stepSeq, attempt }, () =>
            attemptStep(lease, stepContext(ctx, planned, attempt), p, planned, open, attempt),
          ),
        );
      }
    }
  }

  /**
   * The wait_event resume read, as its own fenced checkpoint (REQ-284): a pending waitpoint past
   * its deadline becomes timed_out here, so a late delivery and the timeout can't both win. One
   * still pending (the job was made due early) parks again until its deadline; a cancel flagged
   * while the job was leased ends the run. A crash after this commit settles to the same row.
   */
  async function settleWaitpoint(
    lease: Lease,
    ctx: RunHandlerContext,
    planned: PlannedStep,
  ): Promise<
    | { readonly kind: 'settled'; readonly outcome: WaitpointOutcome }
    | { readonly kind: 'parked' }
    | { readonly kind: 'cancelled' }
  > {
    const res = await ctx.exclusive(
      () =>
        uow.transaction(async (repos) => {
          await repos.jobs.fence(lease);
          if (await repos.runs.cancelRequested(lease)) {
            await endCancelled(repos, lease, false);
            return { ok: true, kind: 'cancelled' as const };
          }
          const read = await repos.waitpoints.settle(lease, planned.stepSeq);
          if (read === null) {
            throw new DomainError(
              'unreachable',
              `wait_event step ${String(planned.stepSeq)} has no waitpoint`,
            );
          }
          const w = read.waitpoint;
          if (w.status === 'pending') {
            await repos.jobs.release(lease, read.msLeft);
            return { ok: true, kind: 'parked' as const };
          }
          if (w.status === 'closed') {
            throw new DomainError('unreachable', `waitpoint ${w.id} is closed but its run is live`);
          }
          const outcome: WaitpointOutcome =
            w.status === 'received'
              ? {
                  status: 'received',
                  event: w.event,
                  key: w.key,
                  payload: w.payload,
                  receivedAt: w.settledAt ?? w.createdAt,
                }
              : { status: 'timed_out', event: w.event, key: w.key };
          return { ok: true, kind: 'settled' as const, outcome };
        }),
      { final: (r) => r.kind !== 'settled' },
    );
    if (res.kind === 'cancelled') runEnded(ctx, 'cancelled');
    if (res.kind === 'parked') ctx.log.info({ status: 'waiting' }, 'wait_event parked again');
    return res.kind === 'settled' ? { kind: 'settled', outcome: res.outcome } : { kind: res.kind };
  }

  /** One attempt of a planned step: its checkpoints and, for a waiting row, its resume. */
  async function attemptStep(
    lease: Lease,
    ctx: RunHandlerContext,
    p: Progress,
    planned: PlannedStep,
    open: OpenStep | null,
    attempt: number,
  ): Promise<Checkpointed> {
    if (
      open?.status === 'waiting' &&
      (planned.nodeType === 'wait_event' || planned.nodeType === 'call_workflow')
    ) {
      const settled = await settleWaitpoint(lease, ctx, planned);
      if (settled.kind !== 'settled') return { done: true };
      const resumed =
        planned.nodeType === 'call_workflow'
          ? resumeCallWorkflow(planned, settled.outcome)
          : resumeWaitEvent(planned, settled.outcome);
      return commitResult(lease, ctx, p, planned, resumed, attempt, null);
    }
    // An approved guarded ai step goes on to call the model under the same row (REQ-499), and an
    // approved agent tool call goes on to dispatch under its row (REQ-286).
    if (
      open?.status === 'waiting' &&
      planned.nodeType !== 'ai' &&
      planned.nodeType !== AGENT_TOOL_STEP
    ) {
      // The job was due (delay) or requeued by approve: the row ends succeeded, uncounted.
      const result = await resumeWaiting(planned);
      const continuation = p.run.recoveryContinuation;
      const resumed =
        result.kind === 'succeeded' &&
        planned.nodeType === 'approval' &&
        continuation?.gateStepSeq === planned.stepSeq &&
        continuation.gateNodeId === planned.node.id
          ? { ...result, next: continuation.targetNodeId }
          : result;
      return commitResult(lease, ctx, p, planned, resumed, attempt, null);
    }
    // Before any dispatch row, budget hold or secret: a type the org's plan leaves out sends nothing.
    const notInPlan =
      planned.result === undefined
        ? extensionRefusal(planned.nodeType, extensionTypes, p.run.runtimeLimits)
        : null;
    if (notInPlan !== null) {
      const failed: StepResult = {
        kind: 'failed',
        class: 'permanent',
        error: { code: 'not_in_plan', message: notInPlan },
      };
      return commitResult(lease, ctx, p, planned, failed, attempt, null);
    }
    if (open?.status === 'dispatching') {
      // The previous lease may have sent. Invalidate its evidence before reusing its key.
      await ctx.exclusive(() =>
        uow.transaction(async (repos) => {
          await repos.jobs.fence(lease);
          await repos.steps.markDispatchReclaimed(lease, open.stepSeq);
          return { ok: true };
        }),
      );
    } else if (planned.isSideEffect) {
      const dispatched = await persistDispatch(lease, ctx, p, planned, attempt);
      if (dispatched.done) return dispatched;
    } else if (planned.result === undefined) {
      const cancelled = await cancelBeforeExecute(lease, ctx);
      if (cancelled !== null) return cancelled;
    }
    // Multi mode: the key is decided before the hold, so a refused step holds nothing and fails
    // ai_key_required, and a mock step is never priced at the operator's model (REQ-754).
    const plannedRouteName = routeOf(p.run, planned);
    const chosen =
      deps.aiKeys !== undefined &&
      isModelStep(planned) &&
      planned.result === undefined &&
      plannedRouteName === undefined
        ? await deps.aiKeys.choose(p.run.workspaceId)
        : undefined;
    // The worker's own provider is exactly no policy, so nothing below tells the two apart
    // (REQ-719 part three).
    const keyChoice = chosen?.kind === 'install' ? undefined : chosen;
    if (keyChoice?.kind === 'refused')
      return commitResult(lease, ctx, p, planned, keyChoice.result, attempt, null);
    // The plan's AI spend limit caps the operator's money, so only a step on the operator's key
    // is held to it; a routed or tenant-mock step is not (REQ-752, D-2261).
    const planHold = deps.planAiSpend !== undefined && keyChoice?.kind === 'operator';
    const holdSettings = deps.aiBudgets ?? deps.planAiSpend;
    if (
      holdSettings !== undefined &&
      (deps.aiBudgets !== undefined || planHold) &&
      isModelStep(planned) &&
      planned.result === undefined
    ) {
      // A routed node ignores its per-node model, as the executor does (D-1643): its hold is
      // priced at the dearest priced model, never below AI_MODEL (#594, D-2673).
      const choice =
        plannedRouteName === undefined
          ? modelFor(
              deps.nodeModels?.allowed,
              holdSettings.model,
              deps.nodeModels === undefined ? undefined : pinnedModels(p),
              planned.node.id,
            )
          : { ok: true, model: holdSettings.model };
      // A model taken off the allowlist fails as the executor would, before anything is held.
      if (!choice.ok) {
        const refused = modelNotAllowed(planned.node.id, choice.model);
        return commitResult(lease, ctx, p, planned, refused, attempt, null);
      }
      // Priced at the model an unrouted node will ask for, not AI_MODEL (REQ-289). A tenant-mock
      // step spends nothing, so it holds nothing (REQ-754).
      const refused =
        keyChoice?.kind === 'mock'
          ? null
          : await holdBudget(
              lease,
              ctx,
              planned,
              attempt,
              { ...holdSettings, model: choice.model },
              { budgets: deps.aiBudgets !== undefined, plan: planHold },
              plannedRouteName !== undefined,
            );
      if (refused !== null) return commitResult(lease, ctx, p, planned, refused, attempt, null);
    }
    if (isAborted(ctx)) return { done: true, aborted: true };
    const { result, elapsedMs, blockedBeforeExecutor } = await execute(
      p,
      planned,
      attempt,
      ctx,
      keyChoice,
    );
    // An aborted attempt commits nothing: its dispatching row stays open for a re-send.
    if (isAborted(ctx)) return { done: true, aborted: true };
    // A reclaimed dispatching row can already have been sent by its previous lease holder.
    // The HTTP adapters positively identify these local refusals without a send record, and a
    // connection that was never made (refused, or a name that didn't resolve; D-1604, ADR-0009).
    const refusedBeforeSend =
      result.kind === 'failed' &&
      result.attempts === undefined &&
      (result.error.code === 'destination_blocked' ||
        result.error.code === 'invalid_request' ||
        result.notSent === true);
    const proved =
      planned.isSideEffect &&
      open?.status !== 'dispatching' &&
      (blockedBeforeExecutor === true || refusedBeforeSend);
    return commitResult(
      lease,
      ctx,
      p,
      planned,
      result,
      attempt,
      elapsedMs,
      proved,
      keyChoice?.kind,
    );
  }

  /**
   * Pins the workflow's per-node models on the run at its first claim (REQ-289, D-1506), in a
   * fenced transaction of its own: jobs first, then runs, and no call in between.
   */
  async function pinNodeModels(
    lease: Lease,
    claimCtx: RunHandlerContext,
    progress: Progress,
  ): Promise<Progress> {
    const models = deps.nodeModels;
    const run = progress.run;
    if (models === undefined || run.aiNodeModels != null) return progress;
    if (!run.snapshot.nodes.some((n) => n.type === 'ai' || n.type === 'agent')) return progress;
    const res = await claimCtx.exclusive(() =>
      uow.transaction(async (repos) => {
        await repos.jobs.fence(lease);
        return {
          ok: true,
          pinned: await repos.runs.pinAiNodeModels(lease, pinFor(models, run.workflowId)),
        };
      }),
    );
    return { ...progress, run: { ...run, aiNodeModels: res.pinned } };
  }

  const runHandler: RunHandler = async (lease, claimCtx) => {
    const progress = await pinNodeModels(lease, claimCtx, await load(lease.runId));
    // The trigger's trace_id, so one id finds every line of the run across claims (SAD 13.1.1).
    const run = {
      workflow_id: progress.run.workflowId,
      ...(progress.run.traceId === null ? {} : { trace_id: progress.run.traceId }),
    };
    const ctx = { ...claimCtx, log: claimCtx.log.child(run) };
    await inClaimSpan(
      {
        runId: progress.run.id,
        workflowId: progress.run.workflowId,
        traceParent: progress.run.traceParent,
      },
      () => withLogFields(run, () => drive(lease, ctx, progress)),
    );
  };

  async function drive(lease: Lease, ctx: RunHandlerContext, progress: Progress): Promise<void> {
    for (;;) {
      if (ctx.signal.aborted) return;
      const { done, aborted } = await step(lease, ctx, progress);
      if (aborted === true) {
        ctx.log.info({ steps_executed: progress.stepsExecuted }, 'run aborted, nothing committed');
        return;
      }
      if (done) {
        ctx.log.info({ steps_executed: progress.stepsExecuted }, 'run checkpointed final');
        return;
      }
    }
  }

  return { runHandler };
}

/** The run's pin; a run with no ai node is never pinned, and an empty pin keeps every default. */
function pinnedModels(p: Progress): ModelPin {
  return p.run.aiNodeModels ?? {};
}

/** One line per run end; a failed run is the line a person must read, so error (SAD 12). */
function logRunEnded(
  ctx: RunHandlerContext,
  status: 'succeeded' | 'failed' | 'cancelled',
  errorCode?: string,
): void {
  if (status === 'failed') ctx.log.error({ status, error_code: errorCode }, 'run ended');
  else ctx.log.info({ status }, 'run ended');
}

/** The step's fields on every line of this attempt (CODING_STANDARDS 11). */
function stepContext(
  ctx: RunHandlerContext,
  planned: PlannedStep,
  attempt: number,
): RunHandlerContext {
  return {
    ...ctx,
    log: ctx.log.child({
      step_seq: planned.stepSeq,
      node_id: planned.node.id,
      node_type: planned.nodeType,
      attempt,
    }),
  };
}

function toOpenStep(row: {
  readonly stepSeq: number;
  readonly nodeId: string;
  readonly nodeType: string;
  readonly status: OpenStep['status'];
  readonly idempotencyKey: string | null;
  readonly attempt: number;
}): OpenStep {
  return {
    stepSeq: row.stepSeq,
    nodeId: row.nodeId,
    nodeType: row.nodeType,
    status: row.status,
    idempotencyKey: row.idempotencyKey,
    attempt: row.attempt,
  };
}

/** The latest succeeded output of each node, in step order: what templates see (SAD 6). */
function outputsOf(steps: readonly StepRecord[]): Record<string, { readonly output: unknown }> {
  const outputs: Record<string, { readonly output: unknown }> = {};
  for (const s of steps) if (s.status === 'succeeded') outputs[s.nodeId] = { output: s.output };
  return outputs;
}

function historyOf(steps: readonly StepRecord[]): StepHistoryEntry[] {
  return steps.flatMap((s) =>
    s.status === 'succeeded'
      ? [{ stepSeq: s.stepSeq, nodeId: s.nodeId, nodeType: s.nodeType, output: s.output }]
      : [],
  );
}

/** A step that calls the model: limits, budgets and the cost ledger treat both alike (REQ-286). */
function isModelStep(planned: PlannedStep): boolean {
  return planned.nodeType === 'ai' || planned.nodeType === 'agent';
}

/**
 * What a budget hold sizes the attempt from. An agent turn sends its whole transcript and tool
 * list, so it is sized from those messages rather than the prompt alone.
 */
function holdInput(planned: PlannedStep): Readonly<Record<string, unknown>> {
  const turn = planned.agentTurn;
  const prompt = planned.input['prompt'];
  const schema = planned.input['output_schema'];
  const { agent } = readAgentParams(planned.input);
  if (turn === undefined || agent === null || typeof prompt !== 'string' || !isJsonObject(schema))
    return planned.input;
  const text = agentMessages(prompt, agent.tools, schema, turn)
    .map((m) => m.content)
    .join('\n');
  return { prompt: text, output_schema: schema };
}

function scopeOf(p: Progress): TemplateScope {
  return { trigger: { body: p.run.input }, nodes: { ...p.outputs } };
}

function toRunError(error: StepError, nodeId: string | undefined): RunError {
  return nodeId === undefined
    ? { code: error.code, message: error.message }
    : { code: error.code, message: error.message, node_id: nodeId };
}

/** An approved row always names its decider (D-060); a missing one is a bug, not ''. */
function decidedByOf(decidedBy: string | null, stepSeq: number): string {
  if (decidedBy === null) {
    throw new DomainError('unreachable', `approval for step ${String(stepSeq)} has no decider`);
  }
  return decidedBy;
}

// A function, not a property read: the signal can fire while the step awaits.
function isAborted(ctx: RunHandlerContext): boolean {
  return ctx.signal.aborted;
}

function priorOf(steps: readonly StepRecord[], openSeq: number | undefined): Prior {
  const row = openSeq === undefined ? undefined : steps.find((r) => r.stepSeq === openSeq);
  if (row === undefined) return NO_PRIOR;
  const { attempts, tokensPrompt, tokensCompletion } = row;
  // Anything else would be silently overwritten by the next write, losing the history.
  if (attempts !== null && !Array.isArray(attempts)) {
    throw new DomainError('unreachable', `step ${String(row.stepSeq)} attempts is not an array`);
  }
  if ((tokensPrompt === null) !== (tokensCompletion === null)) {
    throw new DomainError('unreachable', `step ${String(row.stepSeq)} has half its token counts`);
  }
  return {
    stepSeq: row.stepSeq,
    attempts: attempts ?? [],
    tokens:
      tokensPrompt === null || tokensCompletion === null
        ? null
        : { prompt: tokensPrompt, completion: tokensCompletion },
  };
}

/** One committed attempt's metrics. Labels are node types and classes only, never ids (SAD 12). */
function recordMetrics(
  metrics: StepMetrics | undefined,
  nodeType: string,
  result: StepResult,
  elapsedMs: number | null,
  outcome: { readonly retried: boolean },
): void {
  if (metrics === undefined) return;
  const status =
    result.kind === 'wait_until' || result.kind === 'wait_approval' || result.kind === 'wait_event'
      ? 'waiting'
      : result.kind;
  if (elapsedMs !== null) metrics.stepFinished(nodeType, status, elapsedMs);
  if (result.kind === 'failed') metrics.attemptFailed(nodeType, result.class);
  if (outcome.retried) metrics.retryScheduled(nodeType);
  if (result.kind !== 'succeeded' && result.kind !== 'failed') return;
  if (result.tokens !== undefined) metrics.aiTokens(result.tokens.prompt, result.tokens.completion);
  for (const record of result.attempts ?? []) {
    // Prism-lite marks a reply from a fallback provider (addons.md section 3).
    if (record.kind === 'ai_call' && record.meta?.['x-prism-fallback'] === 'true') {
      metrics.aiFallback(providerLabel(record.meta['x-prism-provider']));
    }
    if (record.kind === 'ai_call' && record.validationErrors.length > 0) {
      metrics.aiSchemaFailure(record.call);
    }
    if (record.kind === 'http_call' && record.replayed) metrics.idempotentReplay(nodeType);
  }
}

// A header value becomes a label, so keep it short and plain or one bad reply mints series.
function providerLabel(value: string | undefined): string {
  return value !== undefined && /^[A-Za-z0-9_.-]{1,32}$/.test(value) ? value : 'unknown';
}

function resultUsage(result: StepResult): {
  attempts: readonly unknown[];
  tokens: TokenUsage | null;
} {
  if (result.kind === 'succeeded' || result.kind === 'failed') {
    return { attempts: result.attempts ?? [], tokens: result.tokens ?? null };
  }
  // A guarded ai step parks with its verdict (REQ-499); a gate parks with none.
  return { attempts: result.kind === 'wait_approval' ? (result.attempts ?? []) : [], tokens: null };
}

function tokenTotal(result: StepResult): number {
  const { tokens } = resultUsage(result);
  return tokens === null ? 0 : tokens.prompt + tokens.completion;
}

/** The row's attempt history and token totals: earlier attempts plus this one (D-073). */
function usageOf(prior: Prior, result: StepResult): Pick<StepWrite, 'attempts' | 'tokens'> {
  const now = resultUsage(result);
  const attempts = [...prior.attempts, ...now.attempts];
  const tokens =
    now.tokens === null
      ? prior.tokens
      : {
          prompt: (prior.tokens?.prompt ?? 0) + now.tokens.prompt,
          completion: (prior.tokens?.completion ?? 0) + now.tokens.completion,
        };
  return {
    ...(attempts.length === 0 ? {} : { attempts }),
    ...(tokens === null ? {} : { tokens }),
  };
}

function unauthorized(result: StepResult): boolean {
  if (result.kind === 'succeeded')
    // A step whose success_statuses lists 401 (REQ-572, D-1490) still gets its token refreshed.
    return (
      typeof result.output === 'object' &&
      result.output !== null &&
      Reflect.get(result.output, 'status') === 401
    );
  return (
    result.kind === 'failed' && result.error.code === 'upstream_http' && result.error.status === 401
  );
}

/** `second` carrying the call records of `first` ahead of its own. */
function withEarlierCalls(first: StepResult, second: StepResult): StepResult {
  const earlier =
    first.kind === 'failed' || first.kind === 'succeeded' ? (first.attempts ?? []) : [];
  if (earlier.length === 0) return second;
  if (second.kind === 'failed' || second.kind === 'succeeded' || second.kind === 'wait_approval')
    return { ...second, attempts: [...earlier, ...(second.attempts ?? [])] };
  return second;
}

function sameHeaders(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): boolean {
  // call_operation's credentials sit in auth (D-1516).
  return (
    JSON.stringify(before['headers']) === JSON.stringify(after['headers']) &&
    JSON.stringify(before['auth']) === JSON.stringify(after['auth'])
  );
}

/** The route the snapshot's `ai_routes` names for this step's node, if it is a routed ai step. */
function routeOf(run: RunState, planned: PlannedStep): string | undefined {
  if (planned.nodeType !== 'ai') return undefined;
  const routes = run.snapshot.ai_routes;
  // Own keys only: a node id like `constructor` must not read Object.prototype as a route.
  if (routes === undefined || !Object.hasOwn(routes, planned.node.id)) return undefined;
  return routes[planned.node.id];
}

/**
 * The route version to pin with this result: the first version a call of this step got back,
 * when the run has none pinned for the route yet (REQ-416, D-1641).
 */
function routePinOf(
  p: Progress,
  planned: PlannedStep,
  result: StepResult,
): { readonly route: string; readonly version: number } | undefined {
  const route = routeOf(p.run, planned);
  if (route === undefined || Object.hasOwn(p.routePins, route)) return undefined;
  if (result.kind !== 'succeeded' && result.kind !== 'failed') return undefined;
  for (const record of result.attempts ?? []) {
    if (record.kind !== 'ai_call') continue;
    const version = routeVersionOf(record.meta);
    if (version !== undefined) return { route, version };
  }
  return undefined;
}
