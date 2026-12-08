import type {
  ApiKey,
  ApiKeyList,
  CreateApiKeyRequest,
  CreatedApiKey,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ApiKeyService, ApiKeyView } from '../services/api-key-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface ApiKeyController {
  create(
    body: CreateApiKeyRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<CreatedApiKey | ErrorBody>>;
  list(): Promise<HttpResult<ApiKeyList | ErrorBody>>;
  get(id: string): Promise<HttpResult<ApiKey | ErrorBody>>;
  revoke(id: string, log: Logger, source: AuditSource): Promise<HttpResult<ApiKey | ErrorBody>>;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function toWire(r: ApiKeyView): ApiKey {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: [...r.scopes],
    created_at: r.createdAt.toISOString(),
    expires_at: iso(r.expiresAt),
    revoked_at: iso(r.revokedAt),
    last_used_at: iso(r.lastUsedAt),
    ...(r.tenant === undefined ? {} : { tenant: r.tenant }),
  };
}

export function createApiKeyController(service: ApiKeyService): ApiKeyController {
  return {
    async create(body, log, source) {
      const res = await service.create(
        {
          name: body.name,
          scopes: body.scopes,
          expiresAt: body.expires_at == null ? null : new Date(body.expires_at),
          ...(body.tenant === undefined ? {} : { tenant: body.tenant }),
        },
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      // The id and prefix only: the key itself never reaches a log.
      log.info({ api_key_id: res.value.record.id }, 'api key created');
      return {
        status: SUCCESS_STATUS.createApiKey,
        body: { ...toWire(res.value.record), key: res.value.key },
        // The one response that carries a credential must not sit in a cache.
        headers: { 'cache-control': 'no-store' },
      };
    },
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listApiKeys, body: { api_keys: res.value.map(toWire) } };
    },
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? { status: SUCCESS_STATUS.getApiKey, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async revoke(id, log, source) {
      const res = await service.revoke(id, source);
      if (!res.ok) return toErrorResult(res.error);
      if (res.value.revoked) log.info({ api_key_id: id }, 'api key revoked');
      return { status: SUCCESS_STATUS.revokeApiKey, body: toWire(res.value.record) };
    },
  };
}
