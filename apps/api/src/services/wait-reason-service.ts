import type { JobRepository, JobWaitReason, UnitOfWork } from '@relay/db';
import { fail, ok, type Result } from './result.js';

export type WaitReasonView = JobWaitReason;

export interface WaitReasonService {
  /** Why a due run isn't claimed (REQ-382), or null when nothing holds it back. */
  of(runId: string): Promise<Result<WaitReasonView | null>>;
}

export function createWaitReasonService(deps: {
  readonly uow: UnitOfWork<{ readonly jobs: Pick<JobRepository, 'waitReason'> }>;
}): WaitReasonService {
  return {
    of: (runId) =>
      deps.uow.transaction(async (repos) => {
        // Every run has its job row, so a missing one is a run this workspace can't see.
        const reason = await repos.jobs.waitReason(runId);
        return reason === 'not_found' ? fail('not_found', `Run ${runId} not found`) : ok(reason);
      }),
  };
}
