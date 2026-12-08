import type { ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { AiRunKeyService, RunKeyView } from '../services/ai-run-key-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiRunKeyController {
  get(workspaceId: string): Promise<HttpResult<RunKeyView | ErrorBody>>;
  mint(workspaceId: string, source: AuditSource): Promise<HttpResult<RunKeyView | ErrorBody>>;
}

const NO_STORE = { 'cache-control': 'no-store' };

export function createAiRunKeyController(service: AiRunKeyService): AiRunKeyController {
  return {
    async get(workspaceId) {
      const res = await service.get(workspaceId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiRunKey, body: res.value, headers: NO_STORE };
    },
    async mint(workspaceId, source) {
      const res = await service.mint(workspaceId, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.mintAiRunKey, body: res.value, headers: NO_STORE };
    },
  };
}
