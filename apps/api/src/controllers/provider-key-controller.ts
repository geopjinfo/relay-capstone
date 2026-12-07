import type { ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { ProviderKeyInput, ProviderKeyList } from '../lib/gateway-admin-client.js';
import type { ProviderKeyService } from '../services/provider-key-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Answer = Promise<HttpResult<ProviderKeyList | ErrorBody>>;

export interface ProviderKeyController {
  keys(workspaceId: string, connectionId: string): Answer;
  rotate(
    workspaceId: string,
    connectionId: string,
    input: ProviderKeyInput,
    source: AuditSource,
  ): Answer;
  revoke(workspaceId: string, connectionId: string, keyId: string, source: AuditSource): Answer;
}

// Key hints and states are credential metadata; no shared cache should keep them.
const NO_STORE = { 'cache-control': 'no-store' };

export function createProviderKeyController(service: ProviderKeyService): ProviderKeyController {
  return {
    async keys(workspaceId, connectionId) {
      const res = await service.keys(workspaceId, connectionId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listProviderKeys, body: res.value, headers: NO_STORE };
    },
    async rotate(workspaceId, connectionId, input, source) {
      const res = await service.rotate(workspaceId, connectionId, input, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.rotateProviderKey, body: res.value, headers: NO_STORE };
    },
    async revoke(workspaceId, connectionId, keyId, source) {
      const res = await service.revoke(workspaceId, connectionId, keyId, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.revokeProviderKey, body: res.value, headers: NO_STORE };
    },
  };
}
