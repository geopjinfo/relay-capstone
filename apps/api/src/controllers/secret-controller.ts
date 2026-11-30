import type {
  ErrorBody,
  PutSecretRequest,
  Secret,
  SecretList,
  SecretVersion as WireVersion,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { SecretService, SecretVersionView } from '../services/secret-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface SecretController {
  put(
    name: string,
    body: PutSecretRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<WireVersion | ErrorBody>>;
  list(): Promise<HttpResult<SecretList | ErrorBody>>;
  get(name: string): Promise<HttpResult<Secret | ErrorBody>>;
  revoke(
    name: string,
    version: number,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<WireVersion | ErrorBody>>;
}

function toWire(v: SecretVersionView): WireVersion {
  return {
    name: v.name,
    version: v.version,
    status: v.status,
    created_at: v.createdAt.toISOString(),
    revoked_at: v.revokedAt === null ? null : v.revokedAt.toISOString(),
  };
}

export function createSecretController(service: SecretService): SecretController {
  return {
    async put(name, body, log, source) {
      const res = await service.put(name, body.value, source);
      if (!res.ok) {
        // The operator's hint stays in the log; the client sees only the 503.
        if (res.error.code === 'secrets_unavailable')
          log.error(
            { secret_name: name },
            "workspace key can't be unwrapped or wrapped: check RELAY_SECRETS_KEK, RELAY_SECRETS_KEK_PREVIOUS and the key service",
          );
        return toErrorResult(res.error);
      }
      // The name and version only: the value never reaches a log.
      log.info({ secret_name: name, secret_version: res.value.version }, 'secret version stored');
      return { status: SUCCESS_STATUS.putSecret, body: toWire(res.value) };
    },
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listSecrets,
        body: {
          secrets: res.value.map((s) => ({
            name: s.name,
            current_version: s.currentVersion,
            versions: s.versions,
            updated_at: s.updatedAt.toISOString(),
          })),
        },
      };
    },
    async get(name) {
      const res = await service.get(name);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.getSecret,
        body: {
          name: res.value.name,
          current_version: res.value.currentVersion,
          versions: res.value.versions.map(toWire),
        },
      };
    },
    async revoke(name, version, log, source) {
      const res = await service.revoke(name, version, source);
      if (!res.ok) return toErrorResult(res.error);
      if (res.value.revoked)
        log.info({ secret_name: name, secret_version: version }, 'secret version revoked');
      return { status: SUCCESS_STATUS.revokeSecret, body: toWire(res.value.record) };
    },
  };
}
