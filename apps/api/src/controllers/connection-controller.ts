import type {
  Connection,
  ConnectionList,
  ConnectionSummary as WireSummary,
  ConnectionVersion as WireVersion,
  ErrorBody,
  PutConnectionRequest,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  ConnectionDetail,
  ConnectionService,
  ConnectionSummaryView,
  ConnectionVersionView,
} from '../services/connection-service.js';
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
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

function toSummary(s: ConnectionSummaryView): WireSummary {
  return {
    name: s.name,
    type: s.type,
    status: s.status,
    current_version: s.currentVersion,
    allowed_origins: [...s.allowedOrigins],
    last_checked_at: iso(s.lastCheckedAt),
    last_error: s.lastError,
    updated_at: s.updatedAt.toISOString(),
  };
}

function toVersion(v: ConnectionVersionView): WireVersion {
  return {
    version: v.version,
    type: v.type,
    config: { ...v.config },
    allowed_origins: [...v.allowedOrigins],
    secrets_from_version: v.secretsFrom,
    created_at: v.createdAt.toISOString(),
  };
}

const toWire = (d: ConnectionDetail): Connection => ({
  ...toSummary(d.summary),
  versions: d.versions.map(toVersion),
});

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
  };
}
