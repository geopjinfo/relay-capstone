import type {
  ErrorBody,
  ExampleList,
  ExampleLoadResponse,
  ExampleRemoveResponse,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ExampleService } from '../services/example-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface ExampleController {
  list(): Res<ExampleList>;
  load(log: Logger, source: AuditSource): Res<ExampleLoadResponse>;
  removeAll(log: Logger, source: AuditSource): Res<ExampleRemoveResponse>;
}

export function createExampleController(service: ExampleService): ExampleController {
  return {
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listExamples,
        body: {
          examples: res.value.map((e) => ({
            workflow_id: e.workflowId,
            template_id: e.templateId,
            name: e.name,
            status: e.status,
            loaded_at: e.loadedAt.toISOString(),
          })),
        },
      };
    },
    async load(log, source) {
      const res = await service.load(log, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.loadExamples,
        body: {
          loaded: res.value.loaded.map((e) => ({
            workflow_id: e.workflowId,
            template_id: e.templateId,
            webhook_secret: e.webhookSecret,
          })),
          skipped: [...res.value.skipped],
          unavailable: [...res.value.unavailable],
        },
      };
    },
    async removeAll(log, source) {
      const res = await service.removeAll(log, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.removeExamples,
        body: {
          removed: [...res.value.removed],
          kept: res.value.kept.map((k) => ({ workflow_id: k.workflowId, reason: k.reason })),
        },
      };
    },
  };
}
