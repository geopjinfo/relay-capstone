import type {
  ErrorBody,
  PutRetryPolicyRequest,
  RetryableCode,
  RetryPolicy,
  RetryPolicyList,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { RetryPolicyService, RetryPolicyView } from '../services/retry-policy-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface RetryPolicyController {
  list(workflowId: string): Res<RetryPolicyList>;
  put(
    workflowId: string,
    nodeId: string,
    body: PutRetryPolicyRequest,
    actor: string,
    source: AuditSource,
  ): Res<RetryPolicy>;
}

const RETRYABLE: ReadonlySet<string> = new Set<RetryableCode>([
  'connection_token_failed',
  'secret_unavailable',
  'upstream_http',
  'upstream_network',
  'upstream_timeout',
]);
// The table's check keeps every stored code retryable; this narrows the type without a cast.
const isRetryable = (code: string): code is RetryableCode => RETRYABLE.has(code);

const toWire = (p: RetryPolicyView): RetryPolicy => ({
  workflow_id: p.workflowId,
  node_id: p.nodeId,
  version: p.version,
  max_attempts: p.maxAttempts,
  base_ms: p.baseMs,
  cap_ms: p.capMs,
  retry_on: p.retryOn.filter(isRetryable),
  created_by: p.createdBy,
  created_at: p.createdAt.toISOString(),
});

export function createRetryPolicyController(service: RetryPolicyService): RetryPolicyController {
  return {
    async list(workflowId) {
      const res = await service.list(workflowId);
      return res.ok
        ? { status: SUCCESS_STATUS.listRetryPolicies, body: { policies: res.value.map(toWire) } }
        : toErrorResult(res.error);
    },
    async put(workflowId, nodeId, body, actor, source) {
      const res = await service.put(
        workflowId,
        nodeId,
        body.version,
        {
          maxAttempts: body.max_attempts,
          baseMs: body.base_ms,
          capMs: body.cap_ms,
          retryOn: body.retry_on,
        },
        actor,
        source,
      );
      return res.ok
        ? { status: SUCCESS_STATUS.putRetryPolicy, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
  };
}
