import type {
  ApprovalRepository,
  ChildRunLink,
  ChildRunRepository,
  ChildRunView,
  AuditRepository,
  RunListFilter,
  RunPageKey,
  RunRepository,
  RecoveryRepository,
  RetryPolicyRepository,
  RunState,
  OpenRetry,
  StepCounts,
  SecretBinding,
  RunSummary,
  StepRecord,
  StepRepository,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { decodeRunCursor, encodeRunCursor } from '../lib/run-cursor.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** A trace step as controllers see it. */
export type StepView = StepRecord;

/** A run with its trace, as controllers see it; they never import the db package. */
export interface RunTrace {
  readonly run: RunState;
  readonly steps: readonly StepRecord[];
  /** Gate step_seq to the approval it created. */
  readonly approvalBySeq: ReadonlyMap<number, string>;
  readonly recoveryChildId?: string;
  /** The call_workflow step that started this run (REQ-285); production only. */
  readonly parentRun?: ChildRunLink;
  /** The runs this run's call_workflow steps started (REQ-285); production only, absent when none. */
  readonly childRuns?: readonly ChildRunView[];
  /** The tenant binding pinned at trigger (REQ-384); production with the flag, members only. */
  readonly secretBinding?: SecretBinding;
}

/** An open retry with the attempts its step gets in all (REQ-369 part two). */
export interface RunListRetry extends OpenRetry {
  readonly maxAttempts: number;
}

/** A run list row; `retry` and `steps` are read only when the request asks (production). */
export interface RunListRow extends RunSummary {
  readonly retry?: RunListRetry | null;
  readonly steps?: StepCounts;
}

/** One page of the run list, newest first (REQ-030, SAD 13.1.8). */
export interface RunListPage {
  readonly runs: readonly RunListRow[];
  /** Pass back as `cursor`; null on the last page. */
  readonly nextCursor: string | null;
}

export interface RunListRequest extends RunListFilter {
  readonly workflowId?: string;
  readonly limit: number;
  readonly cursor?: string;
  /** Read each running row's step in retry_wait (REQ-369) and each row's step counts (REQ-227). */
  readonly production?: boolean;
}

/** One step of a run, with the approval its gate created (REQ-227). */
export interface RunStep {
  readonly step: StepRecord;
  readonly approvalId: string | null;
}

export interface RunService {
  /** `summary` reads the steps without their I/O columns (REQ-227). */
  get(
    runId: string,
    opts?: {
      readonly summary?: boolean;
      /** False for an API key: a key reads runs, not which tenant's secrets they sent (D-1804). */
      readonly showSecretBinding?: boolean;
    },
  ): Promise<Result<RunTrace>>;
  getStep(runId: string, stepSeq: number): Promise<Result<RunStep>>;
  list(req: RunListRequest): Promise<Result<RunListPage>>;
  /** The version a run executes and the one its workflow serves now (REQ-374). */
  version(runId: string): Promise<Result<RunVersionRead>>;
  /**
   * Marks a finished run as seen, so it leaves the attention list (REQ-372). Writes one audit row
   * the first time and nothing after; the run itself never changes.
   */
  acknowledge(runId: string, source: AuditSource): Promise<Result<RunAcknowledged>>;
}

export interface RunVersionRead {
  readonly runId: string;
  readonly workflowId: string;
  readonly workflowVersion: number | null;
  readonly currentVersion: number | null;
}

/** When a run was first acknowledged (REQ-372). */
export interface RunAcknowledged {
  readonly runId: string;
  readonly acknowledgedAt: Date;
}

export interface RunRepositories {
  readonly runs: Pick<
    RunRepository,
    'load' | 'listPage' | 'openRetries' | 'stepCounts' | 'acknowledgedAt' | 'lockAcknowledgement'
  >;
  readonly steps: Pick<StepRepository, 'listForRun' | 'listSummariesForRun' | 'getForRun'>;
  readonly approvals: Pick<ApprovalRepository, 'listForRun'>;
  readonly recovery?: Pick<RecoveryRepository, 'existing'>;
  /** Read only with node retry policies on (RELAY_RETRY_POLICIES), for a retry's cap. */
  readonly retryPolicies?: Pick<RetryPolicyRepository, 'pinnedFor'>;
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly childRuns?: Pick<ChildRunRepository, 'parentOf' | 'childrenOf'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

/**
 * A sortable form of an RFC 3339 UTC time with up to nine fraction digits, so bounds that differ
 * below a millisecond still compare (a `Date` would make them equal).
 */
export function timeOrder(t: string): string {
  const fraction = /\.(\d+)Z$/.exec(t)?.[1] ?? '';
  return `${new Date(t).toISOString().slice(0, 19)}.${fraction.padEnd(9, '0')}`;
}

export function createRunService(deps: {
  readonly uow: UnitOfWork<RunRepositories>;
  /** `toRunPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => RunPageKey | null;
  /** Production with RELAY_SUBWORKFLOWS: a run's trace links its parent and child runs (REQ-285). */
  /**
   * How many attempts a waiting step gets in all (REQ-369 part two): the worker's own rule, and
   * whether node policies (RELAY_RETRY_POLICIES) can override it, as the retries card reads them.
   */
  readonly retryCap?: { readonly workerMaxAttempts: number; readonly nodePolicies: boolean };
  readonly runLinks?: boolean;
  /** Production with RELAY_SECRET_BINDINGS (REQ-384): a run's tenant binding can be shown. */
  readonly secretBindings?: boolean;
}): RunService {
  return {
    get: (runId, opts) =>
      deps.uow.transaction(async (repos) => {
        // The run before its steps: a checkpoint commits a step and the run's new status
        // together, so this order can show a run with one step more than its status implies,
        // never a terminal status with its last step missing (a poller stops on that).
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        const steps =
          opts?.summary === true
            ? await repos.steps.listSummariesForRun(runId)
            : await repos.steps.listForRun(runId);
        const approvals = await repos.approvals.listForRun(runId);
        const recovery = await repos.recovery?.existing(runId);
        const links = deps.runLinks === true ? repos.childRuns : undefined;
        const parentRun = await links?.parentOf(runId);
        const childRuns = (await links?.childrenOf(runId)) ?? [];
        return ok({
          run,
          steps,
          ...(recovery == null ? {} : { recoveryChildId: recovery.id }),
          ...(parentRun == null ? {} : { parentRun }),
          ...(childRuns.length === 0 ? {} : { childRuns }),
          ...(deps.secretBindings === true &&
          opts?.showSecretBinding === true &&
          run.secretBinding !== undefined
            ? { secretBinding: run.secretBinding }
            : {}),
          approvalBySeq: new Map(approvals.map((a) => [a.stepSeq, a.id])),
        });
      }),

    version: (runId) =>
      deps.uow.transaction(async (repos) => {
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        // A workflow saved back to a draft serves nothing, so there is nothing to compare with.
        const workflow = await repos.workflows.get(run.workflowId);
        return ok({
          runId: run.id,
          workflowId: run.workflowId,
          workflowVersion: run.workflowVersion ?? null,
          currentVersion: workflow?.publishedVersion ?? null,
        });
      }),

    getStep: (runId, stepSeq) =>
      deps.uow.transaction(async (repos) => {
        // The run first: it is the workspace-scoped read, so a step of another tenant's run 404s.
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        const step = await repos.steps.getForRun(runId, stepSeq);
        if (step === null) return fail('not_found', `Run ${runId} has no step ${String(stepSeq)}`);
        const approvals = await repos.approvals.listForRun(runId);
        return ok({
          step,
          approvalId: approvals.find((a) => a.stepSeq === stepSeq)?.id ?? null,
        });
      }),

    async list(req) {
      let after: RunPageKey | null = null;
      if (req.cursor !== undefined) {
        const pair = decodeRunCursor(req.cursor);
        after = pair === null ? null : deps.pageKey(pair.createdAt, pair.id);
        if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
      }
      if (
        req.createdFrom !== undefined &&
        req.createdTo !== undefined &&
        timeOrder(req.createdFrom) >= timeOrder(req.createdTo)
      )
        return fail('invalid_request', 'createdFrom must be before createdTo');
      // Checked before the transaction: a bad cursor costs no connection.
      const { cursor, production, ...filter } = req;
      const query = { ...filter, ...(cursor === undefined || after === null ? {} : { after }) };
      return deps.uow.transaction(async (repos) => {
        const page = await repos.runs.listPage(query);
        if (production !== true)
          return ok({
            runs: page.runs,
            nextCursor: page.next === null ? null : encodeRunCursor(page.next),
          });
        // Only a running run can be waiting to retry; the rest skip the read. Its own snapshot
        // under READ COMMITTED: a step dispatched in between reads as no retry, never a wrong one.
        const retries = await repos.runs.openRetries(
          page.runs.filter((r) => r.status === 'running').map((r) => r.id),
        );
        const capped = new Map<string, RunListRetry>();
        for (const [runId, open] of retries) {
          // One read per waiting run on the page, and only with node policies on.
          let pinned: { readonly maxAttempts: number } | null = null;
          if (deps.retryCap?.nodePolicies === true) {
            // Falling back to the worker rule here would show a cap the retries card contradicts.
            if (repos.retryPolicies === undefined)
              throw new Error('run service has node retry policies on but no policy repository');
            pinned = await repos.retryPolicies.pinnedFor(runId, open.nodeId);
          }
          const maxAttempts = pinned?.maxAttempts ?? deps.retryCap?.workerMaxAttempts;
          if (maxAttempts === undefined)
            throw new Error('run service lists retries without a retry cap');
          capped.set(runId, { ...open, maxAttempts });
        }
        const counts = await repos.runs.stepCounts(page.runs.map((r) => r.id));
        return ok({
          runs: page.runs.map((r) => ({
            ...r,
            retry: capped.get(r.id) ?? null,
            steps: counts.get(r.id) ?? { total: 0, succeeded: 0 },
          })),
          nextCursor: page.next === null ? null : encodeRunCursor(page.next),
        });
      });
    },

    acknowledge: (runId, source) =>
      deps.uow.transaction(async (repos) => {
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        // A live run can still fail, so seeing it now says nothing about how it ends.
        if (!FINISHED.has(run.status))
          return fail(
            'run_not_finished',
            `Run ${runId} is ${run.status}; only a finished run is acknowledged`,
          );
        await repos.runs.lockAcknowledgement(runId);
        const earlier = await repos.runs.acknowledgedAt(runId);
        if (earlier !== null) return ok({ runId, acknowledgedAt: earlier });
        await recordAudit(repos.audit, source, {
          area: 'runs',
          action: 'acknowledged',
          targetType: 'run',
          targetId: runId,
          summary: { status: run.status, workflow_id: run.workflowId },
        });
        const at = await repos.runs.acknowledgedAt(runId);
        if (at === null)
          throw new Error(`run ${runId}: the acknowledgement just written is missing`);
        return ok({ runId, acknowledgedAt: at });
      }),
  };
}
