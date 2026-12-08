import type {
  CaptureReceipt,
  ErrorBody,
  SampleCapture,
  SampleCaptureCreateRequest,
  SampleCaptureOpened,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { CaptureView, SampleCaptureService } from '../services/sample-capture-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

/** Sample capture sessions (REQ-336). */
export interface SampleCaptureController {
  open(
    workflowId: string,
    body: SampleCaptureCreateRequest,
    source: AuditSource,
  ): Res<SampleCaptureOpened>;
  get(workflowId: string, captureId: string): Res<SampleCapture>;
  receive(token: string, body: Record<string, unknown>): Res<CaptureReceipt>;
}

const toCapture = (c: CaptureView): SampleCapture => ({
  id: c.id,
  name: c.name,
  status: c.status,
  created_by: c.createdBy,
  created_at: c.createdAt.toISOString(),
  expires_at: c.expiresAt.toISOString(),
  sample_id: c.sampleId,
});

export function createSampleCaptureController(
  service: SampleCaptureService,
): SampleCaptureController {
  return {
    async open(workflowId, body, source) {
      const res = await service.open(workflowId, body.name, source);
      if (!res.ok) return toErrorResult(res.error);
      const { token } = res.value;
      return {
        status: SUCCESS_STATUS.openSampleCapture,
        // The answer holds a live credential: no browser or proxy may keep it.
        headers: { 'cache-control': 'no-store' },
        body: { ...toCapture(res.value), token, path: `/capture/${token}` },
      };
    },
    async get(workflowId, captureId) {
      const res = await service.get(workflowId, captureId);
      return res.ok
        ? { status: SUCCESS_STATUS.getSampleCapture, body: toCapture(res.value) }
        : toErrorResult(res.error);
    },
    async receive(token, body) {
      const res = await service.receive(token, body);
      return res.ok
        ? { status: SUCCESS_STATUS.receiveCapture, body: { captured: true } }
        : toErrorResult(res.error);
    },
  };
}
