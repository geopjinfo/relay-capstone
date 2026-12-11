import { createHash, randomUUID } from 'node:crypto';
import { newToken } from '../lib/tokens.js';
import { DEMO_RUN_LIST_MAX, DEMO_TOKEN_PATTERN, DEMO_TOKEN_PREFIX } from '@relay/contract';
import type {
  DemoRepository,
  DemoRunRecord,
  DemoVisitorRecord,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import type { DemoSettings } from '../config.js';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ApprovalService, DecidedApproval, Decision } from './approval-service.js';
import { fail, ok, type Result, type ServiceFailure } from './result.js';
import type { RecoveryService } from './recovery-service.js';
import type { RunService, RunTrace } from './run-service.js';
import type { TriggerService } from './trigger-service.js';

const HOUR = 3_600;

export interface DemoVisitorGrant {
  readonly visitorId: string;
  /** Goes to the visitor once; only its hash is stored. */
  readonly token: string;
  readonly expiresAt: Date;
}

export interface DemoWorkflowView {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
}

export interface DemoRepositories {
  readonly demo: DemoRepository;
  readonly workflows: Pick<WorkflowRepository, 'get'>;
}

/**
 * The hosted trial (REQ-486, D-1454). A visitor is a token, not a person: it starts only the
 * operator's allowed workflows, under its own hourly limit and the pool's cap, and reads and
 * decides only the runs it started. Starts and decisions go through the same services the
 * platform uses, recorded as the system with the request's id, and a decision as the v1
 * `demo-approver`.
 */
export interface DemoService {
  addVisitor(address: string): Promise<Result<DemoVisitorGrant>>;
  /** The visitor a bearer token belongs to, or null for a malformed, unknown or expired one. */
  visitorFor(token: string): Promise<DemoVisitorRecord | null>;
  workflows(): Promise<Result<readonly DemoWorkflowView[]>>;
  start(
    visitorId: string,
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<{ readonly runId: string }>>;
  runs(visitorId: string): Promise<Result<readonly DemoRunRecord[]>>;
  run(visitorId: string, runId: string): Promise<Result<RunTrace>>;
  decide(
    visitorId: string,
    runId: string,
    decision: Decision,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<DecidedApproval>>;
  /**
   * Previews or confirms recovery of one of the visitor's failed runs (REQ-585), through the
   * platform's recovery service. A child it creates, or finds already created, is linked to the
   * visitor, so they can follow it and the sweep ends it with them.
   */
  recover(
    visitorId: string,
    runId: string,
    operation: DemoRecovery,
    log: Logger,
  ): Promise<Result<RecoveryOutcome>>;
}

export type DemoRecovery =
  { readonly kind: 'preview' } | { readonly kind: 'confirm'; readonly actor: AuditSource };
export type RecoveryOutcome = Extract<
  Awaited<ReturnType<RecoveryService['recover']>>,
  { ok: true }
>['value'];

export const hashDemoToken = (token: string): Buffer =>
  createHash('sha256').update(token, 'utf8').digest();

// Pseudonymous, not anonymous: kept only to count an address's new visitors, and swept with them.
const hashAddress = (address: string): Buffer =>
  createHash('sha256').update(`relay-demo-address:${address}`, 'utf8').digest();

// One answer for a run that doesn't exist and one that isn't the visitor's, so ids can't be probed.
const runNotFound = <T>(): Result<T> => fail('not_found', 'No such run among the ones you started');

function limited(message: string, retryAfterSeconds: number): ServiceFailure {
  return { code: 'rate_limited', message, retryAfterSeconds };
}

export function createDemoService(deps: {
  readonly uow: UnitOfWork<DemoRepositories>;
  readonly triggers: Pick<TriggerService, 'manual'>;
  readonly runs: Pick<RunService, 'get'>;
  readonly approvals: Pick<ApprovalService, 'decide'>;
  /** Null without RELAY_RECOVERY: the trial then offers no recovery either. */
  readonly recovery?: Pick<RecoveryService, 'recover'> | null;
  readonly settings: DemoSettings;
}): DemoService {
  const { uow, settings } = deps;
  const allowed = new Set(settings.workflowIds);
  const owns = (visitorId: string, runId: string) =>
    uow.transaction(async (r) => ({ ok: await r.demo.owns(visitorId, runId) }));

  return {
    async addVisitor(address) {
      const token = newToken(32, DEMO_TOKEN_PREFIX);
      const visitorId = `dv_${randomUUID()}`;
      const added = await uow.transaction(async (r) => {
        const rec = await r.demo.addVisitor(
          {
            id: visitorId,
            tokenHash: hashDemoToken(token),
            addressHash: hashAddress(address),
            ttlSeconds: settings.visitorSeconds,
          },
          settings.visitorsPerAddressHour,
        );
        return { ok: true, rec };
      });
      if (added.rec === null) {
        return {
          ok: false,
          error: limited('Too many new demo visitors from this address; try again later', HOUR),
        };
      }
      return ok({ visitorId, token, expiresAt: added.rec.expiresAt });
    },

    async visitorFor(token) {
      if (!DEMO_TOKEN_PATTERN.test(token)) return null;
      const found = await uow.transaction(async (r) => ({
        ok: true,
        visitor: await r.demo.visitorFor(hashDemoToken(token)),
      }));
      return found.visitor;
    },

    workflows: () =>
      uow.transaction(async (r) => {
        const views: DemoWorkflowView[] = [];
        for (const id of settings.workflowIds) {
          const wf = await r.workflows.get(id);
          // A listed id that isn't seeded or published yet is left out rather than offered.
          if (wf?.publishedVersion == null) continue;
          views.push({ id: wf.id, name: wf.name, description: wf.description });
        }
        return ok(views);
      }),

    async start(visitorId, workflowId, input, log, source) {
      if (!allowed.has(workflowId)) {
        return fail('not_found', 'This workflow is not part of the demo');
      }
      const room = await uow.transaction(async (r) => ({
        ok: true,
        starts: await r.demo.startsSince(visitorId, HOUR),
        active: await r.demo.activeRuns(settings.visitorSeconds),
      }));
      if (room.starts >= settings.startsPerHour) {
        return {
          ok: false,
          error: limited(
            `A demo visitor can start ${String(settings.startsPerHour)} runs an hour`,
            HOUR,
          ),
        };
      }
      if (room.active >= settings.activeRuns) {
        return {
          ok: false,
          error: {
            code: 'queue_full',
            message: 'The demo is busy; try again in a minute',
            retryAfterSeconds: 60,
          },
        };
      }
      const queued = await deps.triggers.manual(workflowId, input, log, source);
      if (!queued.ok) return queued;
      const { runId } = queued.value;
      // The run is queued already. If this write fails it still runs, unseen by the visitor, who
      // gets a 500 and doesn't count it against their limit: harmless for Mock AI seed runs.
      await uow.transaction(async (r) => {
        await r.demo.recordRun(runId, visitorId);
        return { ok: true };
      });
      log.info({ run_id: runId, demo_visitor: visitorId }, 'demo run started');
      return ok({ runId });
    },

    runs: (visitorId) =>
      uow.transaction(async (r) => ok(await r.demo.runsOf(visitorId, DEMO_RUN_LIST_MAX))),

    async run(visitorId, runId) {
      if (!(await owns(visitorId, runId)).ok) return runNotFound();
      return deps.runs.get(runId);
    },

    async decide(visitorId, runId, decision, log, source) {
      if (!(await owns(visitorId, runId)).ok) return runNotFound();
      const trace = await deps.runs.get(runId, { summary: true });
      if (!trace.ok) return trace;
      // The gate the run is parked on is its latest; an earlier one was decided already.
      const gate = [...trace.value.approvalBySeq].sort(([a], [b]) => b - a)[0];
      if (trace.value.run.status !== 'waiting_approval' || gate === undefined) {
        return fail('approval_already_decided', 'This run is not waiting for an approval');
      }
      return deps.approvals.decide(gate[1], decision, {}, log, source);
    },

    async recover(visitorId, runId, operation, log) {
      const recovery = deps.recovery ?? null;
      if (recovery === null) return fail('not_found', 'This demo does not offer recovery');
      if (!(await owns(visitorId, runId)).ok) return runNotFound();
      if (operation.kind === 'confirm') {
        // Only a confirmation that would make a new child meets the trial's limits: an existing
        // child or a refusal answers as the platform route does (REQ-581).
        const plan = await recovery.recover(runId, { kind: 'preview' });
        if (plan.ok && plan.value.plan.outcome === 'eligible') {
          const room = await uow.transaction(async (r) => ({
            ok: true,
            starts: await r.demo.startsSince(visitorId, HOUR),
            active: await r.demo.activeRuns(settings.visitorSeconds),
          }));
          // A child is a run the visitor starts, so it counts against the hourly limit too.
          if (room.starts >= settings.startsPerHour) {
            return {
              ok: false,
              error: limited(
                `A demo visitor can start ${String(settings.startsPerHour)} runs an hour`,
                HOUR,
              ),
            };
          }
          if (room.active >= settings.activeRuns) {
            return {
              ok: false,
              error: {
                code: 'queue_full',
                message: 'The demo is busy; try again in a minute',
                retryAfterSeconds: 60,
              },
            };
          }
        }
      }
      const result = await recovery.recover(runId, operation);
      // The visitor owns the run, so only a purge between the two reads lands here.
      if (!result.ok) return runNotFound();
      const childId =
        result.value.created?.run_id ??
        (result.value.plan.outcome === 'existing_child' ? result.value.plan.run_id : null);
      if (operation.kind === 'confirm' && childId !== null) {
        await uow.transaction(async (r) => {
          await r.demo.recordRun(childId, visitorId);
          return { ok: true };
        });
        log.info(
          { run_id: childId, recovery_of: runId, demo_visitor: visitorId },
          'demo run recovered',
        );
      }
      return ok(result.value);
    },
  };
}
