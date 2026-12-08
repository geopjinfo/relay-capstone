import type {
  ApprovalReceiptRepository,
  ListedApprovalReceipt,
  RunRepository,
  UnitOfWork,
} from '@relay/db';
import { checkChain } from '../lib/approval-receipt.js';
import { fail, ok, type Result } from './result.js';

export interface ReceiptChainView {
  readonly receipts: readonly ListedApprovalReceipt[];
  readonly consistent: boolean;
  readonly brokenAt: number | null;
}

export interface ApprovalReceiptService {
  /** A run's receipts oldest first, each link recomputed (REQ-383). */
  chain(runId: string): Promise<Result<ReceiptChainView>>;
}

export interface ApprovalReceiptRepositories {
  readonly runs: Pick<RunRepository, 'load'>;
  readonly approvalReceipts: Pick<ApprovalReceiptRepository, 'listForRun'>;
}

export function createApprovalReceiptService(deps: {
  readonly uow: UnitOfWork<ApprovalReceiptRepositories>;
}): ApprovalReceiptService {
  return {
    chain: (runId) =>
      deps.uow.transaction(async (repos) => {
        // A run of another workspace is invisible here, like any run read (REQ-210).
        if ((await repos.runs.load(runId)) === null)
          return fail('not_found', `Run ${runId} not found`);
        const receipts = await repos.approvalReceipts.listForRun(runId);
        const { consistent, brokenAt } = checkChain(receipts);
        return ok({ receipts, consistent, brokenAt });
      }),
  };
}
