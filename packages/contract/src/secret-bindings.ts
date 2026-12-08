import { z } from 'zod';
import { Timestamp } from './common.js';
import { SecretName } from './secrets.js';

/**
 * A tenant label (REQ-384): lower case letters, digits, `_` and `-`, at most 64 characters. An
 * API key carries one, and only a run that key starts is that tenant's. The `api_keys_tenant_check`
 * and `workflow_secret_bindings_tenant_check` constraints repeat the pattern.
 */
export const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const Tenant = z
  .string()
  .regex(TENANT_PATTERN, 'must be lower case letters, digits, _ or - (at most 64)');

/** The most names one tenant can bind on one workflow; a definition rarely references more. */
export const SECRET_BINDINGS_MAX = 50;

export const SecretBindingParams = z.strictObject({
  workflowId: z.string().min(1),
  tenant: Tenant,
});
export type SecretBindingParams = z.infer<typeof SecretBindingParams>;

/**
 * `PUT /workflows/{id}/secret-bindings/{tenant}`: the whole map for one tenant, from a name the
 * definition references to the workspace secret that tenant's runs send in its place. An empty
 * map removes the tenant's bindings.
 */
export const PutSecretBindingsRequest = z.strictObject({
  bindings: z
    .record(SecretName, SecretName)
    .refine((m) => Object.keys(m).length <= SECRET_BINDINGS_MAX, {
      message: `at most ${String(SECRET_BINDINGS_MAX)} bindings per tenant`,
    }),
});
export type PutSecretBindingsRequest = z.infer<typeof PutSecretBindingsRequest>;

/** One tenant's bindings on a workflow. Names only: a value is never shown. */
export const TenantSecretBindings = z.strictObject({
  tenant: z.string(),
  bindings: z.record(z.string(), z.string()),
  updated_at: Timestamp,
  updated_by: z.string(),
});
export type TenantSecretBindings = z.infer<typeof TenantSecretBindings>;

export const SecretBindingList = z.strictObject({
  tenants: z.array(TenantSecretBindings),
});
export type SecretBindingList = z.infer<typeof SecretBindingList>;
