import { randomUUID } from 'node:crypto';
import type { IdempotencySupport, RecoveryCreated, RecoveryPreview } from '@relay/contract';
import type { Repositories, RecoveryRepository, RunState, UnitOfWork } from '@relay/db';
import {
  recoveryCeilingFeature,
  requiredFeatures,
  type Catalog,
  type ExtensionCatalog,
} from '@relay/engine';
import type { z } from 'zod';
import type { AuditSource } from '../lib/audit-source.js';
import { startRunTrace } from '../observability/tracing.js';
import { recordAudit } from './audit.js';
import { deriveRecoveryImpact } from './recovery-impact.js';
import { planRecovery, recoveryRefusal } from './recovery-plan.js';
import { jobQueueRules } from './concurrency-key.js';
type RecoveryRepositories = Pick<
  Repositories,
  'runs' | 'steps' | 'jobs' | 'approvals' | 'audit'
> & {
  readonly recovery: RecoveryRepository;
};
type Plan = z.infer<typeof RecoveryPreview>;
type RecoveryResult =
  { ok: false } | { ok: true; value: { plan: Plan; created?: z.infer<typeof RecoveryCreated> } };
type Confirmation = { kind: 'confirm'; actor: AuditSource };
type Operation = Confirmation | { kind: 'preview' };

interface RecoveryDeps {
  readonly uow: UnitOfWork<RecoveryRepositories>;
  readonly catalog: Catalog;
  /** RELAY_EXT_CATALOG's specs, so a run with code steps can be recovered (D-1220). */
  readonly extension?: ExtensionCatalog | null;
  readonly stepCeiling: number;
  readonly priorityOffsetMs?: number;
  /** RELAY_CONCURRENCY_KEYS (REQ-264): the child's job carries the source run's key. */
  readonly concurrencyKeys?: boolean;
  /** RELAY_THROTTLE_KEYS (REQ-266): the child is a new start, throttled as its source was. */
  readonly throttleKeys?: boolean;
  readonly admission?: { readonly maxReadyJobs: number; readonly onRefused: () => void };
  /** RELAY_CONNECTIONS: each connection's declared support, for the preview's badges (REQ-582). */
  readonly declarations?: () => Promise<ReadonlyMap<string, IdempotencySupport>>;
}

const ok = <T>(value: T) => ({ ok: true, value }) as const;

export function createRecoveryService(deps: RecoveryDeps) {
  async function readPlan(
    repos: RecoveryRepositories,
    run: RunState,
    declared: ReadonlyMap<string, IdempotencySupport> | null,
  ) {
    const steps = await repos.steps.listSummariesForRun(run.id);
    if (steps.some((step) => step.finishedAt === null)) return recoveryRefusal('invalid_boundary');
    const approvals = await repos.approvals.listForRun(run.id);
    const approved = new Map(
      approvals.filter((a) => a.status === 'approved').map((a) => [a.stepSeq, a]),
    );
    const planned = planRecovery(
      run,
      steps.map((step) => {
        const row = approved.get(step.stepSeq);
        return row?.nodeId === step.nodeId ? { ...step, approvalMessage: row.message } : step;
      }),
      deps.catalog,
      deps.stepCeiling,
      deps.extension ?? null,
    );
    // Only a preview carries the impact lists; a confirmation never reads them.
    if (declared === null) return planned;
    if (planned.outcome === 'eligible') {
      return {
        ...planned,
        impact: deriveRecoveryImpact(run.snapshot.nodes, steps, planned, declared),
      };
    }
    // ADR-0009 and D-1267: a send that may have landed keeps recovery refused; it is listed so
    // the operator sees which step and why.
    return planned.reason === 'unknown_dispatch_outcome'
      ? { ...planned, impact: deriveRecoveryImpact(run.snapshot.nodes, steps, 'blocked', declared) }
      : planned;
  }

  async function recover(runId: string, operation: Operation) {
    // Read in its own transaction, before the source lock, as the re-run preview does (REQ-482).
    const declared =
      operation.kind === 'confirm' ? null : ((await deps.declarations?.()) ?? new Map());
    const result = await deps.uow.transaction<RecoveryResult>(async (repos) => {
      // Job first. Existing approval rows are only read after the run is known terminal.
      const job = operation.kind === 'confirm' ? await repos.jobs.lockForUpdate(runId) : null;
      const run = await repos.runs.load(
        runId,
        operation.kind === 'confirm' ? { forUpdate: true } : { keyShare: true },
      );
      if (run === null) return { ok: false };
      const existing = await repos.recovery.existing(run.id);
      if (existing !== null) {
        const plan: Plan =
          existing.status === null
            ? recoveryRefusal('recovery_child_purged')
            : {
                outcome: 'existing_child',
                run_id: existing.id,
                status: existing.status,
                recovery_of: run.id,
              };
        return ok({ plan });
      }
      if (run.status !== 'failed') return ok({ plan: recoveryRefusal('run_not_failed') });
      const jobState =
        operation.kind === 'preview' ? await repos.recovery.sourceJobState(run.id) : job?.state;
      if (jobState !== undefined && jobState !== 'done') {
        return ok({ plan: recoveryRefusal('source_job_active') });
      }

      const planned = await readPlan(repos, run, declared);
      if (planned.outcome === 'ineligible') return ok({ plan: planned });
      if (!(await repos.recovery.isPublished(run.workflowId))) {
        return ok({ plan: recoveryRefusal('workflow_not_published') });
      }
      const priorityMs =
        run.snapshot.trigger.priority === 'high' ? (deps.priorityOffsetMs ?? 0) : 0;
      const rules = jobQueueRules(run.snapshot.trigger, run.input, deps);
      const ceilingFeature = recoveryCeilingFeature(deps.stepCeiling);
      // The pins carry over, so a pinned oauth2 version's need does too (REQ-466).
      const carried = (await repos.recovery.sourceFeatures(run.id)).filter(
        (f) => f === 'oauth2_connections' || f === 'oauth2_consent',
      );
      const features = [
        ...new Set([
          ...requiredFeatures({
            ...run,
            recovery: true,
            priorityCredit: priorityMs > 0,
            concurrencyKey: rules.concurrency !== undefined,
            throttleKey: rules.throttle !== undefined,
          }),
          ...carried,
          ceilingFeature,
        ]),
      ].sort();
      if (!(await repos.recovery.workersMatch(ceilingFeature, features))) {
        return ok({ plan: recoveryRefusal('worker_step_ceiling_unverified') });
      }
      if (
        deps.admission !== undefined &&
        (await repos.jobs.dueReadyUpTo(deps.admission.maxReadyJobs)) >= deps.admission.maxReadyJobs
      ) {
        return ok({ plan: recoveryRefusal('queue_full') });
      }

      const { continuation, ...plan } = planned;
      if (operation.kind === 'preview') return ok({ plan });
      const childId = `run_${randomUUID()}`;
      const trace = startRunTrace(run.workflowId);
      try {
        const inserted = await repos.recovery.insertChild({
          source: run,
          childId,
          userId: operation.actor.actorType === 'user' ? operation.actor.actorId : null,
          currentNode: continuation?.gateNodeId ?? plan.restart.node_id,
          carried: plan.carried_step_count,
          requiredFeatures: features,
          continuation,
          traceId: trace.traceId,
          traceParent: trace.traceParent,
        });
        if (!inserted) return ok({ plan: recoveryRefusal('workflow_not_published') });
        await repos.recovery.link(run.id, childId, plan.restart.step_seq);
        await repos.recovery.copyPrefix(run.id, childId);
        await repos.jobs.enqueue(childId, priorityMs, rules.concurrency, rules.throttle);
        await recordAudit(repos.audit, operation.actor, {
          area: 'runs',
          action: 'recovered',
          targetType: 'run',
          targetId: childId,
          summary: {
            workflow_id: run.workflowId,
            workflow_version: run.workflowVersion ?? null,
            recovery_of: run.id,
            carried_step_count: plan.carried_step_count,
          },
        });
        return ok({
          plan,
          created: { run_id: childId, status: 'queued', recovery_of: run.id } as const,
        });
      } finally {
        trace.end();
      }
    });
    if (
      result.ok &&
      operation.kind === 'confirm' &&
      result.value.plan.outcome === 'ineligible' &&
      result.value.plan.reason === 'queue_full'
    ) {
      deps.admission?.onRefused();
    }
    return result;
  }

  return { recover };
}

export type RecoveryService = ReturnType<typeof createRecoveryService>;
