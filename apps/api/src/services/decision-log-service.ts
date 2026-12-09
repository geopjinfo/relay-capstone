import type {
  ApprovalRepository,
  AuditRepository,
  DecisionLogFilter,
  ListedApproval,
  PageKey,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

/** What controllers see; they never import the db package. */
export type DecisionLogFilterView = DecisionLogFilter;

export interface DecisionLogRepositories {
  readonly approvals: Pick<ApprovalRepository, 'listDecisions'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface DecisionLogPageView {
  readonly decisions: readonly ListedApproval[];
  readonly nextCursor: string | null;
}

export interface DecisionLogService {
  list(
    filter: DecisionLogFilterView,
    limit: number,
    cursor: string | undefined,
  ): Promise<Result<DecisionLogPageView>>;
  /** The export is itself audited, in the same transaction as the read. */
  export(
    filter: DecisionLogFilterView,
    source: AuditSource,
  ): Promise<Result<readonly ListedApproval[]>>;
}

const CURSOR_LIST = 'decisions';

/**
 * The decisions log (REQ-371): decided approvals newest first, searchable by decider, workflow,
 * outcome and time, and a CSV export. One transaction per call under the api's workspace, so
 * row-level security holds it to that workspace's approvals.
 */
export function createDecisionLogService(deps: {
  readonly uow: UnitOfWork<DecisionLogRepositories>;
  readonly workspaceId: WorkspaceRef;
  /** `toApprovalPageKey` from the db package: checks a decoded cursor's parts. */
  readonly pageKey: (decidedAt: string, id: string) => PageKey | null;
  readonly exportMax: number;
}): DecisionLogService {
  return {
    async list(filter, limit, cursor) {
      let after: PageKey | undefined;
      if (cursor !== undefined) {
        const parts = decodePageCursor(CURSOR_LIST, 2, cursor);
        const key = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (key === null) return fail('invalid_request', 'cursor is not one this api issued');
        after = key;
      }
      return deps.uow.transaction(async ({ approvals }) => {
        const page = await approvals.listDecisions(filter, limit, after);
        return ok({
          decisions: page.decisions,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(CURSOR_LIST, [page.next.createdAt, page.next.id]),
        });
      });
    },

    export: (filter, source) =>
      deps.uow.transaction(async ({ approvals, audit }) => {
        // One row past the cap says the range is too wide, without counting the whole log.
        const page = await approvals.listDecisions(filter, deps.exportMax);
        if (page.next !== null)
          return fail(
            'range_too_large',
            `more than ${String(deps.exportMax)} decisions match; narrow them with from and to`,
          );
        // Who took a copy of the decisions, and of which slice: never the rows themselves.
        await recordAudit(audit, source, {
          area: 'approvals',
          action: 'decisions_exported',
          targetType: 'workspace',
          targetId: workspaceOf(deps.workspaceId),
          summary: {
            format: 'csv',
            rows: page.decisions.length,
            filter: summaryOf(filter),
          },
        });
        return ok(page.decisions);
      }),
  };
}

function summaryOf(filter: DecisionLogFilterView): Record<string, string> {
  return Object.fromEntries(
    Object.entries(filter).flatMap(([k, v]) =>
      v === undefined ? [] : [[k, v instanceof Date ? v.toISOString() : String(v)]],
    ),
  );
}
