import type { ErrorDetail } from '@relay/contract';
import type {
  AiBudget,
  AiBudgetKey,
  AiBudgetRepository,
  AuditRepository,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export type { AiBudget, AiBudgetKey, AiBudgetScope } from '@relay/db';

export interface AiBudgetRepos {
  readonly aiBudgets: AiBudgetRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface AiBudgetsView {
  readonly monthStart: Date;
  readonly budgets: readonly AiBudget[];
}

export interface AiBudgetChangeView {
  readonly before: string | null;
  readonly after: string | null;
}

/** A workspace's AI budgets (REQ-417, D-1352): everyone reads them, admins set them. */
export interface AiBudgetService {
  list(): Promise<Result<AiBudgetsView>>;
  put(
    key: AiBudgetKey,
    limitMicros: string,
    source: AuditSource,
  ): Promise<Result<AiBudgetChangeView>>;
  remove(key: AiBudgetKey, source: AuditSource): Promise<Result<AiBudgetChangeView>>;
}

type Limit = Pick<AiBudget, 'scope' | 'workflowId' | 'limitMicros'>;

function label(b: AiBudgetKey): string {
  switch (b.scope) {
    case 'workspace':
      return 'the workspace budget';
    case 'workflow':
      return `the budget of workflow ${b.workflowId}`;
    case 'run':
      return b.workflowId === ''
        ? 'the run cap for every workflow'
        : `the run cap for workflow ${b.workflowId}`;
  }
}

/** Does `child` spend inside `parent`, so it must not be larger? */
function within(child: AiBudgetKey, parent: AiBudgetKey): boolean {
  if (parent.scope === 'workspace') return child.scope !== 'workspace';
  if (parent.scope === 'workflow') {
    return (
      child.scope === 'run' && (child.workflowId === '' || child.workflowId === parent.workflowId)
    );
  }
  return false;
}

/**
 * Workspace ⊇ workflow ⊇ run: every budget that spends inside another is at most that one.
 * A run cap for every workflow sits inside each workflow budget too, since it caps their runs.
 */
export function nestingIssues(budgets: readonly Limit[]): ErrorDetail[] {
  const issues: ErrorDetail[] = [];
  for (const child of budgets) {
    for (const parent of budgets) {
      if (within(child, parent) && BigInt(child.limitMicros) > BigInt(parent.limitMicros)) {
        issues.push({
          code: 'budget_not_nested',
          path: child.scope === 'workspace' ? 'limit_micros' : `${child.scope}:${child.workflowId}`,
          message: `${label(child)} (${child.limitMicros}) is larger than ${label(parent)} (${parent.limitMicros})`,
        });
      }
    }
  }
  return issues;
}

const sameKey = (a: AiBudgetKey, b: AiBudgetKey): boolean =>
  a.scope === b.scope && a.workflowId === b.workflowId;

function targetOf(key: AiBudgetKey): { targetType: string; targetId: string } {
  return {
    targetType: 'ai_budget',
    targetId: key.workflowId === '' ? key.scope : `${key.scope}:${key.workflowId}`,
  };
}

export function createAiBudgetService(deps: {
  readonly uow: UnitOfWork<AiBudgetRepos>;
}): AiBudgetService {
  return {
    async list() {
      const res = await deps.uow.transaction(async ({ aiBudgets }) => ({
        ok: true,
        monthStart: await aiBudgets.monthStart(),
        budgets: await aiBudgets.list(),
      }));
      return ok({ monthStart: res.monthStart, budgets: res.budgets });
    },

    async put(key, limitMicros, source) {
      return deps.uow.transaction(
        async ({ aiBudgets, audit }): Promise<Result<AiBudgetChangeView>> => {
          await aiBudgets.lock();
          if (key.workflowId !== '' && !(await aiBudgets.workflowExists(key.workflowId))) {
            return fail<AiBudgetChangeView>('not_found', `workflow ${key.workflowId} not found`);
          }
          const current = await aiBudgets.list();
          const next = [...current.filter((b) => !sameKey(b, key)), { ...key, limitMicros }];
          const issues = nestingIssues(next);
          if (issues.length > 0) {
            return fail<AiBudgetChangeView>(
              'budget_not_nested',
              'a budget would be larger than one it spends inside: workspace ⊇ workflow ⊇ run',
              issues,
            );
          }
          const before = await aiBudgets.put(key, limitMicros, source.actorId);
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'ai_budget_changed',
            ...targetOf(key),
            summary: {
              scope: key.scope,
              workflow_id: key.workflowId || null,
              before,
              after: limitMicros,
            },
          });
          return ok<AiBudgetChangeView>({ before, after: limitMicros });
        },
      );
    },

    async remove(key, source) {
      return deps.uow.transaction(
        async ({ aiBudgets, audit }): Promise<Result<AiBudgetChangeView>> => {
          await aiBudgets.lock();
          const before = await aiBudgets.remove(key);
          if (before === null)
            return fail<AiBudgetChangeView>('not_found', `no ${label(key)} is set`);
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'ai_budget_changed',
            ...targetOf(key),
            summary: { scope: key.scope, workflow_id: key.workflowId || null, before, after: null },
          });
          return ok<AiBudgetChangeView>({ before, after: null });
        },
      );
    },
  };
}
