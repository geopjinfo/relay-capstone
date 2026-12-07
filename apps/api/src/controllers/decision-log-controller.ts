import type {
  Approval,
  DecisionLogExportQuery,
  DecisionLogPage,
  DecisionLogQuery,
  ErrorBody,
} from '@relay/contract';
import { csvCell } from '../lib/audit-export.js';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  DecisionLogFilterView,
  DecisionLogService,
} from '../services/decision-log-service.js';
import { toApproval } from './approval-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface DecisionLogController {
  list(query: DecisionLogQuery): Res<DecisionLogPage>;
  /** The body is CSV text; its content type and file name ride in the headers. */
  export(query: DecisionLogExportQuery, source: AuditSource): Res<string>;
}

/** The CSV columns, in order: who decided what, when, how and why. */
export const DECISION_CSV_COLUMNS = [
  'id',
  'decided_at',
  'status',
  'decided_by',
  'decided_by_user_id',
  'decided_via',
  'decided_role',
  'comment',
  'workflow_id',
  'run_id',
  'node_id',
  'step_seq',
  'message',
  'created_at',
] as const;

function filterOf(query: DecisionLogExportQuery): DecisionLogFilterView {
  return {
    ...(query.decider === undefined ? {} : { decider: query.decider }),
    ...(query.workflowId === undefined ? {} : { workflowId: query.workflowId }),
    ...(query.outcome === undefined ? {} : { outcome: query.outcome }),
    ...(query.from === undefined ? {} : { from: new Date(query.from) }),
    ...(query.to === undefined ? {} : { to: new Date(query.to) }),
  };
}

/** RFC 4180 with formula cells escaped (csvCell): a comment or decider can't run as a formula. */
export function decisionsCsv(decisions: readonly Approval[]): string {
  const lines = [DECISION_CSV_COLUMNS.join(',')];
  for (const d of decisions) {
    lines.push(
      DECISION_CSV_COLUMNS.map((c) => {
        const v = d[c];
        return csvCell(v === undefined ? null : typeof v === 'number' ? String(v) : v);
      }).join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function createDecisionLogController(service: DecisionLogService): DecisionLogController {
  return {
    async list(query) {
      const res = await service.list(filterOf(query), query.limit, query.cursor);
      return res.ok
        ? {
            status: SUCCESS_STATUS.listDecisions,
            body: {
              decisions: res.value.decisions.map(toApproval),
              next_cursor: res.value.nextCursor,
            },
          }
        : toErrorResult(res.error);
    },
    async export(query, source) {
      const res = await service.export(filterOf(query), source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.exportDecisions,
        body: decisionsCsv(res.value.map(toApproval)),
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="approval-decisions.csv"',
          'cache-control': 'no-store',
        },
      };
    },
  };
}
