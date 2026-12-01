import type { ErrorBody, RerunRequest, RerunResponse } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { TriggerService } from '../services/trigger-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** `POST /runs/{runId}/rerun` (REQ-230). */
export interface RerunController {
  rerun(
    runId: string,
    body: RerunRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<RerunResponse | ErrorBody>>;
}

export function createRerunController(service: Pick<TriggerService, 'rerun'>): RerunController {
  return {
    async rerun(runId, body, log, source) {
      const res = await service.rerun(
        runId,
        { version: body.version, ...(body.input === undefined ? {} : { input: body.input }) },
        log,
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.rerun,
        body: {
          run_id: res.value.runId,
          status: 'queued',
          rerun_of: res.value.rerunOf,
          workflow_version: res.value.workflowVersion,
        },
      };
    },
  };
}
