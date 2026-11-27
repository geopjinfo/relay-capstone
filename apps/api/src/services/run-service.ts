import type {
  ApprovalRepository,
  RunRepository,
  RunState,
  StepRecord,
  StepRepository,
  UnitOfWork,
} from '@relay/db';
import { fail, ok, type Result } from './result.js';

/** A run with its trace, as controllers see it; they never import the db package. */
export interface RunTrace {
  readonly run: RunState;
  readonly steps: readonly StepRecord[];
  /** Gate step_seq to the approval it created. */
  readonly approvalBySeq: ReadonlyMap<number, string>;
}

export interface RunService {
  get(runId: string): Promise<Result<RunTrace>>;
}

export interface RunRepositories {
  readonly runs: Pick<RunRepository, 'load'>;
  readonly steps: Pick<StepRepository, 'listForRun'>;
  readonly approvals: Pick<ApprovalRepository, 'listForRun'>;
}

export function createRunService(deps: { readonly uow: UnitOfWork<RunRepositories> }): RunService {
  return {
    get: (runId) =>
      deps.uow.transaction(async (repos) => {
        // Steps before the run: under READ COMMITTED a checkpoint can land between the reads,
        // and this order shows at worst a run a little ahead of its trace, never a step whose
        // run row says it hasn't happened yet.
        const steps = await repos.steps.listForRun(runId);
        const approvals = await repos.approvals.listForRun(runId);
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        return ok({
          run,
          steps,
          approvalBySeq: new Map(approvals.map((a) => [a.stepSeq, a.id])),
        });
      }),
  };
}
