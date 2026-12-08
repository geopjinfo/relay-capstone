import type {
  CatalogConnections,
  Connection,
  ConnectionCheck,
  ConnectionList,
  ConnectionUsage,
  ErrorBody,
  PutConnectionRequest,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ConnectionService } from '../services/connection-service.js';
import { toSummary, toWire } from './connection-wire.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface ConnectionController {
  put(
    name: string,
    body: PutConnectionRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<Connection | ErrorBody>>;
  list(): Promise<HttpResult<ConnectionList | ErrorBody>>;
  get(name: string): Promise<HttpResult<Connection | ErrorBody>>;
  setEnabled(
    name: string,
    enabled: boolean,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<Connection | ErrorBody>>;
  check(
    name: string,
    url: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<ConnectionCheck | ErrorBody>>;
  usage(name: string): Promise<HttpResult<ConnectionUsage | ErrorBody>>;
  /** Names and declared idempotency support only, for editors in the builder (REQ-480). */
  catalog(): Promise<HttpResult<CatalogConnections | ErrorBody>>;
}

export function createConnectionController(service: ConnectionService): ConnectionController {
  return {
    async put(name, body, log, source) {
      const res = await service.put(name, body, source);
      if (!res.ok) {
        if (res.error.code === 'secrets_unavailable')
          log.error(
            { connection_name: name },
            "workspace key can't be unwrapped or wrapped: check RELAY_SECRETS_KEK, RELAY_SECRETS_KEK_PREVIOUS and the key service",
          );
        return toErrorResult(res.error);
      }
      // Name, version and type only: credentials never reach a log.
      log.info(
        {
          connection_name: name,
          connection_version: res.value.summary.currentVersion,
          connection_type: res.value.summary.type,
        },
        'connection version stored',
      );
      return { status: SUCCESS_STATUS.putConnection, body: toWire(res.value) };
    },
    async catalog() {
      const res = await service.declarations();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.catalogConnections,
        body: {
          connections: res.value.map((d) => ({
            name: d.name,
            idempotency: d.idempotency,
            type: d.type,
          })),
        },
      };
    },
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listConnections,
        body: { connections: res.value.map(toSummary) },
      };
    },
    async get(name) {
      const res = await service.get(name);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getConnection, body: toWire(res.value) };
    },
    async setEnabled(name, enabled, log, source) {
      const res = await service.setEnabled(name, enabled, source);
      if (!res.ok) return toErrorResult(res.error);
      log.info(
        { connection_name: name, connection_status: res.value.summary.status },
        enabled ? 'connection enabled' : 'connection disabled',
      );
      return { status: SUCCESS_STATUS.setConnectionEnabled, body: toWire(res.value) };
    },
    async check(name, url, log, source) {
      const res = await service.check(name, url, source);
      if (!res.ok) return toErrorResult(res.error);
      const c = res.value;
      // The outcome only: the url's path may name an account, and the credential never logs.
      log.info(
        {
          connection_name: name,
          connection_version: c.version,
          connection_check: c.status,
          http_status: c.httpStatus,
          error_code: c.error,
        },
        'connection checked',
      );
      return {
        status: SUCCESS_STATUS.checkConnection,
        body: {
          name: c.name,
          version: c.version,
          status: c.status,
          http_status: c.httpStatus,
          error: c.error,
          checked_at: c.checkedAt.toISOString(),
          recorded: c.recorded,
        },
      };
    },
    async usage(name) {
      const res = await service.usage(name);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.connectionUsage,
        body: {
          name: res.value.name,
          workflows: res.value.workflows.map((w) => ({
            id: w.id,
            name: w.name,
            version: w.version,
          })),
          truncated: res.value.truncated,
        },
      };
    },
  };
}
