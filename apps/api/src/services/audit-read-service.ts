import type {
  AuditEventRecord,
  AuditFilter,
  AuditPageKey,
  AuditReadRepository,
  AuditRepository,
  AuditVerifyReport,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

/** What controllers see; they never import the db package. */
export type AuditEventView = AuditEventRecord;
export type AuditFilterView = AuditFilter;
export type AuditVerifyView = AuditVerifyReport;

export interface AuditReadRepositories {
  readonly auditRead: AuditReadRepository;
  readonly audit: AuditRepository;
}

export interface AuditEventPage {
  readonly events: readonly AuditEventView[];
  readonly nextCursor: string | null;
}

export interface AuditReadService {
  list(filter: AuditFilterView, limit: number, cursor?: string): Promise<Result<AuditEventPage>>;
  verify(range: Pick<AuditFilterView, 'from' | 'to'>): Promise<Result<AuditVerifyView>>;
  /** The export is itself an audited action, recorded in the same transaction as the read. */
  export(
    filter: AuditFilterView,
    format: 'jsonl' | 'csv',
    source: AuditSource,
  ): Promise<Result<readonly AuditEventView[]>>;
}

const CURSOR_LIST = 'audit';

/**
 * The audit trail's read side (REQ-215b): a filtered, newest-first list with an opaque cursor,
 * a chain verify for a time range, and an export. Each call is one transaction under the api's
 * workspace, so row-level security holds it to that workspace's events and seals.
 */
export function createAuditReadService(deps: {
  readonly uow: UnitOfWork<AuditReadRepositories>;
  readonly workspaceId: WorkspaceRef;
  readonly pageKey: (occurredAt: string, id: string) => AuditPageKey | null;
  readonly exportMax: number;
  readonly verifyMax: number;
}): AuditReadService {
  const tooLarge = (what: string, max: number) =>
    fail(
      'range_too_large',
      `the range holds more than ${String(max)} events to ${what}; narrow it with from and to`,
    );
  return {
    async list(filter, limit, cursor) {
      let after: AuditPageKey | undefined;
      if (cursor !== undefined) {
        const parts = decodePageCursor(CURSOR_LIST, 2, cursor);
        const key = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (key === null) return fail('invalid_request', 'cursor is not one this api issued');
        after = key;
      }
      return deps.uow.transaction(async ({ auditRead }) => {
        const page = await auditRead.page(filter, limit, after);
        return ok({
          events: page.events,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(CURSOR_LIST, [page.next.occurredAt, page.next.id]),
        });
      });
    },

    verify: (range) =>
      deps.uow.transaction(async ({ auditRead }) => {
        const report = await auditRead.verify(range, deps.verifyMax);
        return report === 'too_many' ? tooLarge('verify', deps.verifyMax) : ok(report);
      }),

    export: (filter, format, source) =>
      deps.uow.transaction(async ({ auditRead, audit }) => {
        const rows = await auditRead.export(filter, deps.exportMax);
        if (rows === 'too_many') return tooLarge('export', deps.exportMax);
        // Who took a copy of the trail, in what form, of which slice: never the rows themselves.
        await recordAudit(audit, source, {
          area: 'data',
          action: 'audit_exported',
          targetType: 'workspace',
          targetId: workspaceOf(deps.workspaceId),
          summary: { format, rows: rows.length, filter: { ...filter } },
        });
        return ok(rows);
      }),
  };
}
