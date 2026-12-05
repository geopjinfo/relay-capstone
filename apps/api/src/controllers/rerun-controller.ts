import type { ErrorBody, RerunPreview, RerunRequest, RerunResponse } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { Result } from '../services/result.js';
import type { TriggerService } from '../services/trigger-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Re-run a finished run (REQ-230) or preview its impact (REQ-368). */
export interface RerunController {
  preview(runId: string): Promise<HttpResult<RerunPreview | ErrorBody>>;
  rerun(
    runId: string,
    body: RerunRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<RerunResponse | ErrorBody>>;
}

export function createRerunController(
  service: Pick<TriggerService, 'rerun'>,
  preview: (runId: string) => Promise<Result<RerunPreview>>,
): RerunController {
  return {
    async preview(runId) {
      const res = await preview(runId);
      return res.ok
        ? { status: SUCCESS_STATUS.rerunPreview, body: res.value }
        : toErrorResult(res.error);
    },
    async rerun(runId, body, log, source) {
      const res = await service.rerun(
        runId,
        {
          version: body.version,
          ...(body.input === undefined ? {} : { input: body.input }),
          ...(body.acknowledge_repeats === true ? { acknowledgedRepeats: true } : {}),
        },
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
