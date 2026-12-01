import type {
  EraseRunResponse,
  ErrorBody,
  SubjectErasureRequest,
  SubjectErasureResponse,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ErasureService } from '../services/erasure-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Erasure by run and by subject (REQ-267 part two, D-329). */
export interface ErasureController {
  eraseRun(
    runId: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<EraseRunResponse | ErrorBody>>;
  eraseSubject(
    body: SubjectErasureRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<SubjectErasureResponse | ErrorBody>>;
}

export function createErasureController(service: ErasureService): ErasureController {
  return {
    async eraseRun(runId, log, source) {
      const res = await service.eraseRun(runId, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.eraseRun, body: { run_id: res.value.runId, erased: true } };
    },
    async eraseSubject(body, log, source) {
      const res = await service.eraseSubject(body.subject, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.eraseSubject, body: res.value };
    },
  };
}
