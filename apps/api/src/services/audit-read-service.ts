import type {
  AuditEventRecord,
  AuditFilter,
  OrgAuditEventRecord,
  OrgAuditFilter,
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
export type OrgAuditEventView = OrgAuditEventRecord;
export type OrgAuditFilterView = OrgAuditFilter;

export interface OrgAuditEventPage {
  readonly events: readonly OrgAuditEventView[];
  readonly nextCursor: string | null;
}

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
  /** The org's events across its workspaces (REQ-767); org owners and admins only. */
  orgList(
    filter: OrgAuditFilterView,
    limit: number,
    cursor: string | undefined,
    source: AuditSource,
  ): Promise<Result<OrgAuditEventPage>>;
  /** As `export`, across the org; recorded in the caller's workspace. */
  orgExport(
    filter: OrgAuditFilterView,
    format: 'jsonl' | 'csv',
    source: AuditSource,
  ): Promise<Result<readonly OrgAuditEventView[]>>;
}

const CURSOR_LIST = 'audit';
// Its own cursor kind, so a workspace list's cursor can't page the org's list or back.
const CURSOR_ORG_LIST = 'org-audit';
const ORG_ADMINS_ONLY = "Only the organization's owners and admins read its audit";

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
  // undefined: no cursor; null: one this api didn't issue for this list.
  const keyOf = (kind: string, cursor: string | undefined): AuditPageKey | undefined | null => {
    if (cursor === undefined) return undefined;
    const parts = decodePageCursor(kind, 2, cursor);
    return parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
  };
  // A workspace role is not an org role: an admin of one workspace may be a plain org member,
  // and an API key or the demo token speaks for no one in the org.
  const orgAdmin = async (auditRead: AuditReadRepository, source: AuditSource) =>
    source.actorType === 'user' &&
    source.actorId !== null &&
    ['owner', 'admin'].includes((await auditRead.orgRole(source.actorId)) ?? 'none');
  return {
    async list(filter, limit, cursor) {
      const after = keyOf(CURSOR_LIST, cursor);
      if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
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

    async orgList(filter, limit, cursor, source) {
      const after = keyOf(CURSOR_ORG_LIST, cursor);
      return deps.uow.transaction(async ({ auditRead }) => {
        // The role first, so a caller who may not read the org learns nothing from a cursor.
        if (!(await orgAdmin(auditRead, source))) return fail('forbidden', ORG_ADMINS_ONLY);
        if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
        const page = await auditRead.orgPage(filter, limit, after);
        return ok({
          events: page.events,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(CURSOR_ORG_LIST, [page.next.occurredAt, page.next.id]),
        });
      });
    },

    orgExport: (filter, format, source) =>
      deps.uow.transaction(async ({ auditRead, audit }) => {
        if (!(await orgAdmin(auditRead, source))) return fail('forbidden', ORG_ADMINS_ONLY);
        const rows = await auditRead.orgExport(filter, deps.exportMax);
        if (rows === 'too_many') return tooLarge('export', deps.exportMax);
        await recordAudit(audit, source, {
          area: 'data',
          action: 'org_audit_exported',
          targetType: 'workspace',
          targetId: workspaceOf(deps.workspaceId),
          summary: { format, rows: rows.length, filter: { ...filter } },
        });
        return ok(rows);
      }),
  };
}
