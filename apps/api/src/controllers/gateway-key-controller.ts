import type {
  ErrorBody,
  GatewayKey,
  GatewayKeyInput,
  GatewayKeyList,
  MintedGatewayKey,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { GatewayKeyService } from '../services/gateway-key-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface GatewayKeyController {
  list(workspaceId: string): Promise<HttpResult<GatewayKeyList | ErrorBody>>;
  mint(
    workspaceId: string,
    input: GatewayKeyInput,
    source: AuditSource,
  ): Promise<HttpResult<MintedGatewayKey | ErrorBody>>;
  revoke(
    workspaceId: string,
    keyId: string,
    source: AuditSource,
  ): Promise<HttpResult<GatewayKey | ErrorBody>>;
}

// A mint answer holds a live key; no cache anywhere should keep it, nor the key metadata.
const NO_STORE = { 'cache-control': 'no-store' };

export function createGatewayKeyController(service: GatewayKeyService): GatewayKeyController {
  return {
    async list(workspaceId) {
      const res = await service.list(workspaceId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listGatewayKeys, body: res.value, headers: NO_STORE };
    },
    async mint(workspaceId, input, source) {
      const res = await service.mint(workspaceId, input, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.mintGatewayKey, body: res.value, headers: NO_STORE };
    },
    async revoke(workspaceId, keyId, source) {
      const res = await service.revoke(workspaceId, keyId, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.revokeGatewayKey, body: res.value, headers: NO_STORE };
    },
  };
}
