import type {
  AuditEvent,
  AuditEventList,
  AuditEventListQuery,
  AuditExportQuery,
  AuditVerifyQuery,
  AuditVerifyResult,
  ErrorBody,
  OrgAuditEvent,
  OrgAuditEventList,
  OrgAuditEventListQuery,
  OrgAuditExportQuery,
} from '@relay/contract';
import { toCsv, toJsonl, toOrgCsv } from '../lib/audit-export.js';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  AuditEventView,
  AuditFilterView,
  AuditReadService,
  OrgAuditEventView,
  OrgAuditFilterView,
} from '../services/audit-read-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AuditController {
  list(query: AuditEventListQuery): Promise<HttpResult<AuditEventList | ErrorBody>>;
  verify(query: AuditVerifyQuery): Promise<HttpResult<AuditVerifyResult | ErrorBody>>;
  /** The body is the export's text; its content type and file name ride in the headers. */
  export(query: AuditExportQuery, source: AuditSource): Promise<HttpResult<string | ErrorBody>>;
  orgList(
    query: OrgAuditEventListQuery,
    source: AuditSource,
  ): Promise<HttpResult<OrgAuditEventList | ErrorBody>>;
  orgExport(
    query: OrgAuditExportQuery,
    source: AuditSource,
  ): Promise<HttpResult<string | ErrorBody>>;
}

export function toWireEvent(e: AuditEventView): AuditEvent {
  return {
    id: e.id,
    occurred_at: e.occurredAt,
    actor_type: e.actorType,
    actor_id: e.actorId,
    channel: e.channel,
    area: e.area,
    action: e.action,
    target_type: e.targetType,
    target_id: e.targetId,
    outcome: e.outcome,
    summary: e.summary,
    request_id: e.requestId,
    trace_id: e.traceId,
    sealed: e.sealed,
  };
}

const toWireOrgEvent = (e: OrgAuditEventView): OrgAuditEvent => ({
  ...toWireEvent(e),
  workspace_id: e.workspaceId,
});

function orgFilterOf(q: OrgAuditEventListQuery | OrgAuditExportQuery): OrgAuditFilterView {
  return {
    ...filterOf(q),
    ...(q.workspaceId === undefined ? {} : { workspaceId: q.workspaceId }),
  };
}

/** The query's filters, without paging or format, and without the ones left unset. */
function filterOf(
  q: AuditEventListQuery | AuditExportQuery | OrgAuditEventListQuery | OrgAuditExportQuery,
): AuditFilterView {
  const { from, to, actorType, actorId, area, action, targetType, targetId, channel, outcome } = q;
  return {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(actorType === undefined ? {} : { actorType }),
    ...(actorId === undefined ? {} : { actorId }),
    ...(area === undefined ? {} : { area }),
    ...(action === undefined ? {} : { action }),
    ...(targetType === undefined ? {} : { targetType }),
    ...(targetId === undefined ? {} : { targetId }),
    ...(channel === undefined ? {} : { channel }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

const CONTENT_TYPE = {
  jsonl: 'application/x-ndjson; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
} as const;

export function createAuditController(service: AuditReadService): AuditController {
  return {
    async list(query) {
      const res = await service.list(filterOf(query), query.limit, query.cursor);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAuditEvents,
        body: { events: res.value.events.map(toWireEvent), next_cursor: res.value.nextCursor },
      };
    },
    async verify(query) {
      const range = {
        ...(query.from === undefined ? {} : { from: query.from }),
        ...(query.to === undefined ? {} : { to: query.to }),
      };
      const res = await service.verify(range);
      if (!res.ok) return toErrorResult(res.error);
      const r = res.value;
      return {
        status: SUCCESS_STATUS.verifyAudit,
        body: {
          status: r.status,
          from: query.from ?? null,
          to: query.to ?? null,
          events_checked: r.eventsChecked,
          events_unsealed: r.eventsUnsealed,
          seals_checked: r.sealsChecked,
          seals_retired: r.sealsRetired,
          first_seq: r.firstSeq,
          last_seq: r.lastSeq,
          broken: r.broken,
        },
      };
    },
    async export(query, source) {
      const res = await service.export(filterOf(query), query.format, source);
      if (!res.ok) return toErrorResult(res.error);
      const events = res.value.map(toWireEvent);
      return {
        status: SUCCESS_STATUS.exportAudit,
        body: query.format === 'csv' ? toCsv(events) : toJsonl(events),
        headers: {
          'content-type': CONTENT_TYPE[query.format],
          'content-disposition': `attachment; filename="audit-events.${query.format}"`,
          'cache-control': 'no-store',
        },
      };
    },
    async orgList(query, source) {
      const res = await service.orgList(orgFilterOf(query), query.limit, query.cursor, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAuditEvents,
        body: { events: res.value.events.map(toWireOrgEvent), next_cursor: res.value.nextCursor },
      };
    },
    async orgExport(query, source) {
      const res = await service.orgExport(orgFilterOf(query), query.format, source);
      if (!res.ok) return toErrorResult(res.error);
      const events = res.value.map(toWireOrgEvent);
      return {
        status: SUCCESS_STATUS.exportAudit,
        body: query.format === 'csv' ? toOrgCsv(events) : toJsonl(events),
        headers: {
          'content-type': CONTENT_TYPE[query.format],
          'content-disposition': `attachment; filename="org-audit-events.${query.format}"`,
          'cache-control': 'no-store',
        },
      };
    },
  };
}
