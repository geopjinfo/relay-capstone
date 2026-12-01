import type { ErrorBody, RetentionSettings } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { RetentionService, RetentionSettingsView } from '../services/retention-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** A workspace's run retention (REQ-267, D-328). */
export interface RetentionController {
  get(): Promise<HttpResult<RetentionSettings | ErrorBody>>;
  put(
    body: RetentionSettings,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<RetentionSettings | ErrorBody>>;
}

const toBody = (v: RetentionSettingsView): RetentionSettings => ({
  run_retention_days: v.runRetentionDays,
});

export function createRetentionController(service: RetentionService): RetentionController {
  return {
    async get() {
      const res = await service.get();
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getRetention, body: toBody(res.value) };
    },
    async put(body, log, source) {
      const res = await service.set(body.run_retention_days, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.putRetention, body: toBody(res.value) };
    },
  };
}
