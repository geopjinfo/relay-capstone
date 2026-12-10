import { randomBytes } from 'node:crypto';
import type {
  OrgPlanRepository,
  PlanUsageRepository,
  Repositories,
  SampleRow,
  SampleSummary,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';

export type { SampleRow as SampleView, SampleSummary as SampleSummaryView } from '@relay/db';
import {
  countingStorage,
  planAdmitsStorage,
  storageBusy,
  storageOrgToDrop,
  type PlanWarning,
  type StorageAdded,
  type StorageGate,
} from './plan-gate.js';
import { fail, ok, type Result } from './result.js';

/** `plans` and `planUsage` are read only with `planStorage` set. */
export type SampleRepos = Pick<Repositories, 'workflows' | 'samples'> & {
  readonly plans?: Pick<OrgPlanRepository, 'orgLimits'>;
  readonly planUsage?: Pick<PlanUsageRepository, 'storage' | 'jsonBytes'>;
};

/** A saved sample or pin, with the plan's storage warning when the save crossed 80%. */
export type SavedSample = SampleRow & { readonly planWarning?: PlanWarning };

/**
 * The bytes a save adds to the org's storage (REQ-752 part four, D-2322) against its plan, or
 * ok(null) with no check wired. A replacement adds only what it grows by, both sides sized as
 * jsonb datums, so a save that shrinks a sample passes even a spent limit.
 */
export async function sampleStorageHeld(
  repos: SampleRepos,
  planStorage: StorageGate | undefined,
  data: unknown,
  replacing: unknown,
  admitted: (added: StorageAdded) => void,
): Promise<Result<PlanWarning | null>> {
  if (planStorage === undefined) return ok(null);
  const { planUsage } = repos;
  if (planUsage === undefined) throw new Error('the plan repositories are not wired');
  return planAdmitsStorage(
    repos,
    async () =>
      (await planUsage.jsonBytes(data)) -
      (replacing === undefined ? 0 : await planUsage.jsonBytes(replacing)),
    planStorage,
    admitted,
  );
}

const withWarning = (row: SampleRow, warning: PlanWarning | null): SavedSample =>
  warning === null ? row : { ...row, planWarning: warning };

/** Live samples and pins per workflow. Counted without a lock, so a race may pass it by one. */
export const SAMPLE_CAP = 50;
/** Days a sample lives after its last save (D-535). */
export const SAMPLE_TTL_DAYS = 30;

export interface SampleInput {
  readonly name: string;
  readonly data: Record<string, unknown>;
  readonly containsPersonalData: boolean;
}

/** Builder test data (REQ-334): never read by the worker, the hooks or a run. */
export interface SampleService {
  list(workflowId: string): Promise<Result<SampleSummary[]>>;
  get(workflowId: string, sampleId: string): Promise<Result<SampleRow>>;
  create(
    workflowId: string,
    sample: SampleInput & { readonly sourceRunId: string | null },
    source: AuditSource,
  ): Promise<Result<SavedSample>>;
  update(workflowId: string, sampleId: string, change: SampleInput): Promise<Result<SavedSample>>;
  remove(workflowId: string, sampleId: string): Promise<Result<null>>;
  putPin(
    workflowId: string,
    nodeId: string,
    data: Record<string, unknown>,
    source: AuditSource,
  ): Promise<Result<SavedSample>>;
  removePin(workflowId: string, nodeId: string): Promise<Result<null>>;
}

const workflowNotFound = <T>(id: string) => fail<T>('not_found', `Workflow ${id} not found`);
const sampleNotFound = <T>(workflowId: string, sampleId: string) =>
  fail<T>('not_found', `Workflow ${workflowId} has no sample ${sampleId}`);

const newId = (): string => `smp_${randomBytes(12).toString('hex')}`;
const writer = (s: AuditSource): string | null =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

export function createSampleService(deps: {
  readonly uow: UnitOfWork<Pick<Repositories, 'runs'> & SampleRepos>;
  /** Multi mode (REQ-752 part four, D-2322): a save counts against the plan's storage_bytes. */
  readonly planStorage?: StorageGate;
}): SampleService {
  const { uow, planStorage } = deps;
  return {
    list: (workflowId) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        return ok(await repos.samples.list(workflowId));
      }),

    get: (workflowId, sampleId) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        const row = await repos.samples.get(workflowId, sampleId);
        return row === null ? sampleNotFound(workflowId, sampleId) : ok(row);
      }),

    create: (workflowId, sample, source) =>
      countingStorage(planStorage, (admitted) =>
        uow.transaction(async (repos): Promise<Result<SavedSample>> => {
          if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
          if (sample.sourceRunId !== null) {
            // The input was read through GET /runs/{id}; this only checks it came from this workflow.
            const run = await repos.runs.load(sample.sourceRunId);
            if (run?.workflowId !== workflowId) {
              return fail<SampleRow>(
                'invalid_request',
                `Run ${sample.sourceRunId} is not a run of ${workflowId}`,
                [
                  {
                    code: 'invalid_request',
                    path: 'body.source_run_id',
                    message: 'must name a run of this workflow',
                  },
                ],
              );
            }
          }
          // Before the purge, so its row locks aren't held across a storage scan.
          const held = await sampleStorageHeld(
            repos,
            planStorage,
            sample.data,
            undefined,
            admitted,
          );
          if (!held.ok) return held;
          await repos.samples.purgeExpired(workflowId);
          if ((await repos.samples.count(workflowId)) >= SAMPLE_CAP) {
            return fail<SampleRow>(
              'sample_limit_reached',
              `Workflow ${workflowId} already has ${String(SAMPLE_CAP)} samples and pins`,
            );
          }
          const row = await repos.samples.create(
            workflowId,
            {
              id: newId(),
              name: sample.name,
              data: sample.data,
              // A copied run input is personal data whatever the client says.
              containsPersonalData: sample.sourceRunId !== null || sample.containsPersonalData,
              sourceRunId: sample.sourceRunId,
              createdBy: writer(source),
            },
            SAMPLE_TTL_DAYS,
          );
          return ok(withWarning(row, held.value));
        }),
      ).catch((err: unknown) => storageBusy<SavedSample>(err)),

    update: (workflowId, sampleId, change) =>
      countingStorage(planStorage, (admitted) =>
        uow.transaction(async (repos): Promise<Result<SavedSample>> => {
          if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
          // Reads skip expired rows, so the purge can wait until after the storage scan.
          const current = await repos.samples.get(workflowId, sampleId);
          if (current?.kind !== 'trigger') return sampleNotFound(workflowId, sampleId);
          const held = await sampleStorageHeld(
            repos,
            planStorage,
            change.data,
            current.data,
            admitted,
          );
          if (!held.ok) return held;
          await repos.samples.purgeExpired(workflowId);
          const row = await repos.samples.update(
            workflowId,
            sampleId,
            {
              ...change,
              containsPersonalData: current.sourceRunId !== null || change.containsPersonalData,
            },
            SAMPLE_TTL_DAYS,
          );
          return row === null
            ? sampleNotFound(workflowId, sampleId)
            : ok(withWarning(row, held.value));
        }),
      ).catch((err: unknown) => storageBusy<SavedSample>(err)),

    remove: (workflowId, sampleId) =>
      countingStorage(planStorage, (admitted) =>
        uow.transaction(async (repos): Promise<Result<null>> => {
          if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
          await repos.samples.purgeExpired(workflowId);
          if (!(await repos.samples.remove(workflowId, sampleId))) {
            return sampleNotFound(workflowId, sampleId);
          }
          const orgId = await storageOrgToDrop(repos, planStorage);
          if (orgId !== undefined) admitted({ orgId, bytes: -1 });
          return ok(null);
        }),
      ),

    putPin: (workflowId, nodeId, data, source) =>
      countingStorage(planStorage, (admitted) =>
        uow.transaction(async (repos): Promise<Result<SavedSample>> => {
          if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
          // Reads skip expired rows, so the purge can wait until after the storage scan.
          const existing = (await repos.samples.list(workflowId)).find(
            (s) => s.kind === 'pin' && s.nodeId === nodeId,
          );
          // A pin replaces the step's last one, so only what it grows by counts.
          const replaced =
            existing === undefined || planStorage === undefined
              ? undefined
              : (await repos.samples.get(workflowId, existing.id))?.data;
          const held = await sampleStorageHeld(repos, planStorage, data, replaced, admitted);
          if (!held.ok) return held;
          await repos.samples.purgeExpired(workflowId);
          if (existing === undefined && (await repos.samples.count(workflowId)) >= SAMPLE_CAP) {
            return fail<SampleRow>(
              'sample_limit_reached',
              `Workflow ${workflowId} already has ${String(SAMPLE_CAP)} samples and pins`,
            );
          }
          const row = await repos.samples.putPin(
            workflowId,
            nodeId,
            { id: newId(), data, createdBy: writer(source) },
            SAMPLE_TTL_DAYS,
          );
          return ok(withWarning(row, held.value));
        }),
      ).catch((err: unknown) => storageBusy<SavedSample>(err)),

    removePin: (workflowId, nodeId) =>
      countingStorage(planStorage, (admitted) =>
        uow.transaction(async (repos): Promise<Result<null>> => {
          if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
          await repos.samples.purgeExpired(workflowId);
          if (!(await repos.samples.removePin(workflowId, nodeId))) {
            return fail<null>('not_found', `Step ${nodeId} of ${workflowId} has no pin`);
          }
          const orgId = await storageOrgToDrop(repos, planStorage);
          if (orgId !== undefined) admitted({ orgId, bytes: -1 });
          return ok(null);
        }),
      ),
  };
}
