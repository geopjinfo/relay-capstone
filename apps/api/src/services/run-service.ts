import type {
  ApprovalRepository,
  RunListFilter,
  RunPageKey,
  RunRepository,
  RunState,
  RunSummary,
  StepRecord,
  StepRepository,
  UnitOfWork,
} from '@relay/db';
import { decodeRunCursor, encodeRunCursor } from '../lib/run-cursor.js';
import { fail, ok, type Result } from './result.js';

/** A run with its trace, as controllers see it; they never import the db package. */
export interface RunTrace {
  readonly run: RunState;
  readonly steps: readonly StepRecord[];
  /** Gate step_seq to the approval it created. */
  readonly approvalBySeq: ReadonlyMap<number, string>;
}

/** One page of the run list, newest first (REQ-030, SAD 13.1.8). */
export interface RunListPage {
  readonly runs: readonly RunSummary[];
  /** Pass back as `cursor`; null on the last page. */
  readonly nextCursor: string | null;
}

export interface RunListRequest extends RunListFilter {
  readonly workflowId?: string;
  readonly limit: number;
  readonly cursor?: string;
}

export interface RunService {
  get(runId: string): Promise<Result<RunTrace>>;
  list(req: RunListRequest): Promise<Result<RunListPage>>;
}

export interface RunRepositories {
  readonly runs: Pick<RunRepository, 'load' | 'listPage'>;
  readonly steps: Pick<StepRepository, 'listForRun'>;
  readonly approvals: Pick<ApprovalRepository, 'listForRun'>;
}

export function createRunService(deps: {
  readonly uow: UnitOfWork<RunRepositories>;
  /** `toRunPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => RunPageKey | null;
}): RunService {
  return {
    get: (runId) =>
      deps.uow.transaction(async (repos) => {
        // The run before its steps: a checkpoint commits a step and the run's new status
        // together, so this order can show a run with one step more than its status implies,
        // never a terminal status with its last step missing (a poller stops on that).
        const run = await repos.runs.load(runId);
        if (run === null) return fail('not_found', `Run ${runId} not found`);
        const steps = await repos.steps.listForRun(runId);
        const approvals = await repos.approvals.listForRun(runId);
        return ok({
          run,
          steps,
          approvalBySeq: new Map(approvals.map((a) => [a.stepSeq, a.id])),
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
        req.createdFrom >= req.createdTo
      )
        return fail('invalid_request', 'createdFrom must be before createdTo');
      // Checked before the transaction: a bad cursor costs no connection.
      const { cursor, ...filter } = req;
      const query = { ...filter, ...(cursor === undefined || after === null ? {} : { after }) };
      return deps.uow.transaction(async (repos) => {
        const page = await repos.runs.listPage(query);
        return ok({
          runs: page.runs,
          nextCursor: page.next === null ? null : encodeRunCursor(page.next),
        });
      });
    },
  };
}
