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
import { deriveRecoveryImpact } from '../lib/recovery-impact.js';
import {
  ORG_SUSPENDED,
  PAYMENT_OVERDUE,
  planRecovery,
  recoveryRefusal,
} from '../lib/recovery-plan.js';
import { jobQueueRules } from '../lib/concurrency-key.js';
import { planAdmits, type PlanRepositories } from './plan-gate.js';
import type { ServiceFailure } from './result.js';
import type { Logger } from '../observability/logger.js';
type RecoveryRepositories = Pick<
  Repositories,
  'runs' | 'steps' | 'jobs' | 'approvals' | 'audit' | 'intakeHolds'
> &
  PlanRepositories & {
    readonly recovery: RecoveryRepository;
  };
type Plan = z.infer<typeof RecoveryPreview>;
type RecoveryResult =
  | { ok: false }
  | {
      ok: true;
      value: {
        plan: Plan;
        created?: z.infer<typeof RecoveryCreated>;
        /** Set when the refusal is a held workflow's cap (REQ-385), not queue admission. */
        heldCap?: number;
        /** Set when the refusal is the org's suspension (REQ-780), for the 403's message. */
        suspendedAt?: Date;
        /** Set when the org's plan has no runs left this month (REQ-752). */
        planRefusal?: ServiceFailure;
      };
    };
type Confirmation = { kind: 'confirm'; actor: AuditSource };
// A preview's actor is the caller whose tenant it checks; the trial's visitor has none (REQ-585).
type Operation = Confirmation | { kind: 'preview'; actor?: AuditSource };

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
  /**
   * RELAY_INTAKE_HOLD (REQ-385): a held workflow's recovery waits parked, and is refused as
   * queue_full once `maxHeldRuns` of its runs wait.
   */
  readonly intakeHold?: { readonly maxHeldRuns: number };
  /**
   * RELAY_BILLING dunning (REQ-773): when the org's payment went overdue, once past its grace;
   * null otherwise. Read in its own transaction before the recovery one, like the caller's tenant.
   */
  readonly overdueSince?: () => Promise<Date | null>;
  /** Multi mode (REQ-780): when the operator suspended the org, or null. Read as overdueSince is. */
  readonly suspendedSince?: () => Promise<Date | null>;
  /** Multi mode (REQ-752, D-2183): the child counts against the org plan's runs per month. */
  readonly planLimits?: { readonly log: Logger };
  /** RELAY_CONNECTIONS: each connection's declared support, for the preview's badges (REQ-582). */
  readonly declarations?: () => Promise<ReadonlyMap<string, IdempotencySupport>>;
  /**
   * RELAY_SECRET_BINDINGS (REQ-384): the calling key's tenant, read before the recovery
   * transaction. A key for another tenant can't recover a tenant's run, as it can't re-run one.
   */
  readonly callerTenant?: (actor: AuditSource) => Promise<string | null>;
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
    // The preview too (#799): its impact list is as much the other tenant's as the run is.
    const caller =
      operation.actor === undefined ? null : ((await deps.callerTenant?.(operation.actor)) ?? null);
    const overdue = (await deps.overdueSince?.()) ?? null;
    const suspendedAt = (await deps.suspendedSince?.()) ?? null;
    const result = await deps.uow.transaction<RecoveryResult>(async (repos) => {
      // Job first. Existing approval rows are only read after the run is known terminal.
      const job = operation.kind === 'confirm' ? await repos.jobs.lockForUpdate(runId) : null;
      const run = await repos.runs.load(
        runId,
        operation.kind === 'confirm' ? { forUpdate: true } : { keyShare: true },
      );
      if (run === null) return { ok: false };
      // Answered as not found, so the key learns nothing about the other tenant's run.
      const tenant = run.secretBinding?.tenant;
      if (caller !== null && tenant !== undefined && caller !== tenant) return { ok: false };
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
      // The pins carry over, so a pinned oauth2 version's need does too (REQ-466), and so do a
      // tenant's secret bindings (REQ-384).
      const carried = (await repos.recovery.sourceFeatures(run.id)).filter(
        (f) => f === 'oauth2_connections' || f === 'oauth2_consent' || f === 'secret_bindings',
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
      // A recovered run is a new run, so dunning (REQ-773) and suspension (REQ-780) refuse it.
      if (suspendedAt !== null) return ok({ plan: recoveryRefusal(ORG_SUSPENDED), suspendedAt });
      if (overdue !== null) return ok({ plan: recoveryRefusal(PAYMENT_OVERDUE) });
      // And the plan's month counts it as it counts a re-run (REQ-752).
      if (deps.planLimits !== undefined) {
        const planned = await planAdmits(repos, 'runs', deps.planLimits.log);
        if (!planned.ok) {
          return ok({ plan: recoveryRefusal(planned.error.code), planRefusal: planned.error });
        }
      }
      if (
        deps.admission !== undefined &&
        (await repos.jobs.dueReadyUpTo(deps.admission.maxReadyJobs)) >= deps.admission.maxReadyJobs
      ) {
        return ok({ plan: recoveryRefusal('queue_full') });
      }
      // The intake gate (D-1760 C1): KEY SHARE on the workflow row before the child's insert.
      const intake =
        deps.intakeHold === undefined
          ? { found: true, held: false, heldRuns: 0 }
          : await repos.intakeHolds.admission(run.workflowId, deps.intakeHold.maxHeldRuns);
      if (
        deps.intakeHold !== undefined &&
        intake.held &&
        intake.heldRuns >= deps.intakeHold.maxHeldRuns
      ) {
        return ok({ plan: recoveryRefusal('queue_full'), heldCap: deps.intakeHold.maxHeldRuns });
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
        if (deps.intakeHold === undefined)
          await repos.jobs.enqueue(childId, priorityMs, rules.concurrency, rules.throttle);
        else
          await repos.jobs.enqueueAtIntake(
            childId,
            priorityMs,
            intake.held,
            rules.concurrency,
            rules.throttle,
          );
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
      result.value.plan.reason === 'queue_full' &&
      result.value.heldCap === undefined
    ) {
      deps.admission?.onRefused();
    }
    return result;
  }

  return { recover };
}

export type RecoveryService = ReturnType<typeof createRecoveryService>;
