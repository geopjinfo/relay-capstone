import { randomBytes } from 'node:crypto';
import type { Repositories, SampleRow, SampleSummary, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';

export type { SampleRow as SampleView, SampleSummary as SampleSummaryView } from '@relay/db';
import { fail, ok, type Result } from './result.js';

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
  ): Promise<Result<SampleRow>>;
  update(workflowId: string, sampleId: string, change: SampleInput): Promise<Result<SampleRow>>;
  remove(workflowId: string, sampleId: string): Promise<Result<null>>;
  putPin(
    workflowId: string,
    nodeId: string,
    data: Record<string, unknown>,
    source: AuditSource,
  ): Promise<Result<SampleRow>>;
  removePin(workflowId: string, nodeId: string): Promise<Result<null>>;
}

const workflowNotFound = <T>(id: string) => fail<T>('not_found', `Workflow ${id} not found`);
const sampleNotFound = <T>(workflowId: string, sampleId: string) =>
  fail<T>('not_found', `Workflow ${workflowId} has no sample ${sampleId}`);

const newId = (): string => `smp_${randomBytes(12).toString('hex')}`;
const writer = (s: AuditSource): string | null =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

export function createSampleService(deps: {
  readonly uow: UnitOfWork<Pick<Repositories, 'workflows' | 'samples' | 'runs'>>;
}): SampleService {
  const { uow } = deps;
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
      uow.transaction(async (repos) => {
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
        await repos.samples.purgeExpired(workflowId);
        if ((await repos.samples.count(workflowId)) >= SAMPLE_CAP) {
          return fail<SampleRow>(
            'sample_limit_reached',
            `Workflow ${workflowId} already has ${String(SAMPLE_CAP)} samples and pins`,
          );
        }
        return ok(
          await repos.samples.create(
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
          ),
        );
      }),

    update: (workflowId, sampleId, change) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        await repos.samples.purgeExpired(workflowId);
        const current = await repos.samples.get(workflowId, sampleId);
        if (current?.kind !== 'trigger') return sampleNotFound(workflowId, sampleId);
        const row = await repos.samples.update(
          workflowId,
          sampleId,
          {
            ...change,
            containsPersonalData: current.sourceRunId !== null || change.containsPersonalData,
          },
          SAMPLE_TTL_DAYS,
        );
        return row === null ? sampleNotFound(workflowId, sampleId) : ok(row);
      }),

    remove: (workflowId, sampleId) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        await repos.samples.purgeExpired(workflowId);
        return (await repos.samples.remove(workflowId, sampleId))
          ? ok(null)
          : sampleNotFound(workflowId, sampleId);
      }),

    putPin: (workflowId, nodeId, data, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        await repos.samples.purgeExpired(workflowId);
        const existing = (await repos.samples.list(workflowId)).some(
          (s) => s.kind === 'pin' && s.nodeId === nodeId,
        );
        if (!existing && (await repos.samples.count(workflowId)) >= SAMPLE_CAP) {
          return fail<SampleRow>(
            'sample_limit_reached',
            `Workflow ${workflowId} already has ${String(SAMPLE_CAP)} samples and pins`,
          );
        }
        return ok(
          await repos.samples.putPin(
            workflowId,
            nodeId,
            { id: newId(), data, createdBy: writer(source) },
            SAMPLE_TTL_DAYS,
          ),
        );
      }),

    removePin: (workflowId, nodeId) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(workflowId)) === null) return workflowNotFound(workflowId);
        await repos.samples.purgeExpired(workflowId);
        return (await repos.samples.removePin(workflowId, nodeId))
          ? ok(null)
          : fail<null>('not_found', `Step ${nodeId} of ${workflowId} has no pin`);
      }),
  };
}
