import type { IdempotencySupport } from '@relay/contract';
import type { AiBudget, AiBudgetRepository, UnitOfWork, WorkflowRepository } from '@relay/db';
import { fail, ok, type Result } from './result.js';
import { riskOf, type RiskContext, type RiskView } from '../lib/workflow-risk.js';

export interface WorkflowRiskRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getVersion'>;
  /** Present only with RELAY_AI_BUDGETS on. */
  readonly budgets?: Pick<AiBudgetRepository, 'list'>;
}

export interface WorkflowRiskView extends RiskView {
  readonly workflowId: string;
  /** Null when the draft was read: asked for, or the workflow serves no version. */
  readonly version: number | null;
}

export interface WorkflowRiskService {
  /** `version` undefined and `draft` false: the serving version, else the draft. */
  risk(
    workflowId: string,
    pick: { readonly version?: number; readonly draft: boolean },
  ): Promise<Result<WorkflowRiskView>>;
}

/** A budget covers a workflow when it is workspace-wide, its own, or a run cap for every workflow. */
export function budgetedFor(budgets: readonly AiBudget[], workflowId: string): boolean {
  return budgets.some(
    (b) => b.scope === 'workspace' || b.workflowId === '' || b.workflowId === workflowId,
  );
}

/**
 * One workflow version's risk (REQ-601, D-1576): the version asked for, else the serving version,
 * else the draft. Read-only, in one transaction under the api's workspace.
 */
export function createWorkflowRiskService(deps: {
  readonly uow: UnitOfWork<WorkflowRiskRepositories>;
  /** Connection idempotency declarations, when connections are on (REQ-480). */
  readonly declarations?: () => Promise<ReadonlyMap<string, IdempotencySupport>>;
}): WorkflowRiskService {
  return {
    async risk(workflowId, pick) {
      const declared = (await deps.declarations?.()) ?? new Map<string, IdempotencySupport>();
      return deps.uow.transaction(async ({ workflows, budgets }) => {
        const wf = await workflows.get(workflowId);
        if (wf === null) return fail('not_found', `Workflow ${workflowId} not found`);
        const wanted = pick.draft ? null : (pick.version ?? wf.publishedVersion);
        let definition = wf.definition;
        if (wanted !== null) {
          const v = await workflows.getVersion(workflowId, wanted);
          if (v === null)
            return fail('not_found', `Workflow ${workflowId} has no version ${String(wanted)}`);
          definition = v.definition;
        }
        const ctx: RiskContext = {
          declared,
          budgeted: budgets === undefined ? false : budgetedFor(await budgets.list(), workflowId),
        };
        return ok({ workflowId, version: wanted, ...riskOf(definition, ctx) });
      });
    },
  };
}
