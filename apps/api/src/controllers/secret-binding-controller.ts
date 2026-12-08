import type { ErrorBody, PutSecretBindingsRequest, SecretBindingList } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  SecretBindingService,
  TenantBindingsView,
} from '../services/secret-binding-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface SecretBindingController {
  list(workflowId: string): Res<SecretBindingList>;
  put(
    workflowId: string,
    tenant: string,
    body: PutSecretBindingsRequest,
    actor: string,
    source: AuditSource,
  ): Res<SecretBindingList>;
}

const toWire = (tenants: readonly TenantBindingsView[]): SecretBindingList => ({
  tenants: tenants.map((t) => ({
    tenant: t.tenant,
    bindings: { ...t.bindings },
    updated_at: t.updatedAt.toISOString(),
    updated_by: t.updatedBy,
  })),
});

export function createSecretBindingController(
  service: SecretBindingService,
): SecretBindingController {
  return {
    async list(workflowId) {
      const res = await service.list(workflowId);
      return res.ok
        ? { status: SUCCESS_STATUS.listSecretBindings, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async put(workflowId, tenant, body, actor, source) {
      const res = await service.put(workflowId, tenant, body.bindings, actor, source);
      return res.ok
        ? { status: SUCCESS_STATUS.putSecretBindings, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
  };
}
