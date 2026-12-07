import type {
  AiCapture,
  AiCaptureChange,
  AiCaptureUpdate,
  AiRequestContent,
  AiRequestList,
  AiRequestListQuery,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { AiCaptureService } from '../services/ai-capture-service.js';
import type { AiRequestService } from '../services/ai-request-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiRequestController {
  list(
    workspaceId: string,
    query: AiRequestListQuery,
  ): Promise<HttpResult<AiRequestList | ErrorBody>>;
  capture(): Promise<HttpResult<AiCapture | ErrorBody>>;
  setCapture(
    body: AiCaptureUpdate,
    source: AuditSource,
  ): Promise<HttpResult<AiCaptureChange | ErrorBody>>;
  content(
    requestId: string,
    source: AuditSource,
  ): Promise<HttpResult<AiRequestContent | ErrorBody>>;
}

// Call metadata ties runs to keys and costs, and stored text is the prompts themselves; no shared
// cache should keep either.
const NO_STORE = { 'cache-control': 'no-store' };

/** The query back as the gateway's parameters; the names match, so only the values change. */
function paramsOf(q: AiRequestListQuery): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined) params[k] = String(v);
  }
  return params;
}

export function createAiRequestController(
  service: AiRequestService,
  capture: AiCaptureService,
): AiRequestController {
  return {
    async capture() {
      const res = await capture.get();
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiCapture, body: res.value, headers: NO_STORE };
    },
    async setCapture(body, source) {
      const res = await capture.set(body, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.setAiCapture, body: res.value, headers: NO_STORE };
    },
    async content(requestId, source) {
      const res = await capture.content(requestId, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiRequestContent, body: res.value, headers: NO_STORE };
    },
    async list(workspaceId, query) {
      const res = await service.list({ ...paramsOf(query), workspace_id: workspaceId });
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAiRequests,
        body: res.value,
        headers: NO_STORE,
      };
    },
  };
}
