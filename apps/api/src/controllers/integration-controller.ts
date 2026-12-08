import type {
  ErrorBody,
  Integration,
  IntegrationDiff,
  IntegrationList,
  IntegrationOperation,
  PutIntegrationRequest,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { IntegrationService } from '../services/integration-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface IntegrationController {
  put(
    name: string,
    body: PutIntegrationRequest,
    log: Logger,
    source: AuditSource,
  ): Res<Integration>;
  list(): Res<IntegrationList>;
  get(name: string): Res<Integration>;
  operation(name: string, operationId: string, version?: number): Res<IntegrationOperation>;
  diff(name: string, from?: number, to?: number): Res<IntegrationDiff>;
}

export function createIntegrationController(service: IntegrationService): IntegrationController {
  return {
    async put(name, body, log, source) {
      const res = await service.put(name, body, source);
      if (!res.ok) {
        if (res.error.code === 'spec_refused')
          // The code only: importer messages can quote spec text, and a spec is not for the log.
          log.info(
            { integration_name: name, refusal: res.error.details?.[0]?.code ?? 'unknown' },
            'openapi spec refused',
          );
        return toErrorResult(res.error);
      }
      const { detail, created } = res.value;
      log.info(
        {
          integration_name: name,
          integration_version: detail.current_version,
          operation_count: detail.operation_count,
          created,
        },
        created ? 'integration version stored' : 'integration spec unchanged',
      );
      return {
        status: created
          ? SUCCESS_STATUS.createIntegrationVersion
          : SUCCESS_STATUS.keepIntegrationVersion,
        body: detail,
      };
    },
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listIntegrations,
        body: { integrations: [...res.value] },
      };
    },
    async get(name) {
      const res = await service.get(name);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getIntegration, body: res.value };
    },
    async operation(name, operationId, version) {
      const res = await service.operation(name, operationId, version);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getIntegrationOperation, body: res.value };
    },
    async diff(name, from, to) {
      const res = await service.diff(name, from, to);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.diffIntegrationVersions, body: res.value };
    },
  };
}
