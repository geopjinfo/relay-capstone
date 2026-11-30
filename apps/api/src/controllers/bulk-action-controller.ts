import type {
  BulkAction,
  BulkActionCreated,
  BulkCancelRequest,
  BulkFilter,
  BulkRerunRequest,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  BulkActionService,
  BulkActionView,
  BulkRequest,
} from '../services/bulk-action-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Bulk cancel and re-run (REQ-232, D-327). */
export interface BulkActionController {
  cancel(
    body: BulkCancelRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<BulkActionCreated | ErrorBody>>;
  rerun(
    body: BulkRerunRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<BulkActionCreated | ErrorBody>>;
  get(id: string): Promise<HttpResult<BulkAction | ErrorBody>>;
  stop(id: string, log: Logger, source: AuditSource): Promise<HttpResult<BulkAction | ErrorBody>>;
}

/** The contract filter in the run list's terms (REQ-225), with only the keys that were sent. */
function toRunFilter(f: BulkFilter): BulkRequest['filter'] {
  return {
    ...(f.workflowId === undefined ? {} : { workflowId: f.workflowId }),
    ...(f.status === undefined ? {} : { statuses: [...new Set(f.status)] }),
    ...(f.trigger === undefined ? {} : { triggerType: f.trigger }),
    ...(f.errorCode === undefined ? {} : { errorCode: f.errorCode }),
    ...(f.createdFrom === undefined ? {} : { createdFrom: f.createdFrom }),
    ...(f.createdTo === undefined ? {} : { createdTo: f.createdTo }),
    ...(f.idPrefix === undefined ? {} : { idPrefix: f.idPrefix }),
  };
}

function toBody(a: BulkActionView): BulkAction {
  return {
    bulk_action_id: a.id,
    action: a.action,
    status: a.status,
    filter: a.filter,
    version: a.version,
    total: a.total,
    counts: a.counts,
    created_at: a.createdAt.toISOString(),
    finished_at: a.finishedAt === null ? null : a.finishedAt.toISOString(),
  };
}

export function createBulkActionController(service: BulkActionService): BulkActionController {
  async function create(
    req: BulkRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<BulkActionCreated | ErrorBody>> {
    const res = await service.create(req, log, source);
    if (!res.ok) return toErrorResult(res.error);
    return {
      status: SUCCESS_STATUS.bulkCreate,
      body: {
        bulk_action_id: res.value.id,
        action: req.action,
        status: res.value.status,
        total: res.value.total,
      },
    };
  }
  const expected = (n: number | undefined) => (n === undefined ? {} : { expectedCount: n });

  return {
    cancel: (body, log, source) =>
      create(
        {
          action: 'cancel',
          filter: toRunFilter(body.filter),
          filterJson: body.filter,
          version: null,
          ...expected(body.expected_count),
        },
        log,
        source,
      ),
    rerun: (body, log, source) =>
      create(
        {
          action: 'rerun',
          filter: toRunFilter(body.filter),
          filterJson: body.filter,
          version: body.version,
          ...expected(body.expected_count),
        },
        log,
        source,
      ),
    async get(id) {
      const res = await service.get(id);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.bulkGet, body: toBody(res.value) };
    },
    async stop(id, log, source) {
      const res = await service.stop(id, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.bulkStop, body: toBody(res.value) };
    },
  };
}
