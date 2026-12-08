import type {
  AuditRepository,
  SecretRepository,
  TenantBindings,
  UnitOfWork,
  WorkflowRepository,
  WorkflowSecretBindingRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface SecretBindingRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getForUpdate'>;
  readonly secretBindings: WorkflowSecretBindingRepository;
  readonly secrets: Pick<SecretRepository, 'currentVersions'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** What controllers see of a tenant's bindings; they never import the db package. */
export type TenantBindingsView = TenantBindings;

export interface SecretBindingService {
  list(workflowId: string): Promise<Result<readonly TenantBindings[]>>;
  /** Replaces one tenant's whole map; an empty map removes it. Answers with every tenant's. */
  put(
    workflowId: string,
    tenant: string,
    bindings: Readonly<Record<string, string>>,
    actor: string,
    source: AuditSource,
  ): Promise<Result<readonly TenantBindings[]>>;
}

/**
 * Per-tenant secret bindings (REQ-384, D-1689): which workspace secret a tenant's runs send for
 * each name a workflow references. Kept outside the definition, so publish and the strict parser
 * are untouched; a trigger reads them in its own transaction and pins what it chose.
 */
export function createSecretBindingService(deps: {
  readonly uow: UnitOfWork<SecretBindingRepositories>;
}): SecretBindingService {
  const { uow } = deps;
  const missing = (workflowId: string) => fail('not_found', `Workflow ${workflowId} not found`);
  return {
    list: (workflowId) =>
      uow.transaction(async (repos) =>
        (await repos.workflows.get(workflowId)) === null
          ? missing(workflowId)
          : ok(await repos.secretBindings.list(workflowId)),
      ),

    put: (workflowId, tenant, bindings, actor, source) =>
      uow.transaction(async (repos) => {
        // The workflow row first, as every definition write takes it, then the bindings.
        if ((await repos.workflows.getForUpdate(workflowId)) === null) return missing(workflowId);
        const targets = [...new Set(Object.values(bindings))];
        const current = await repos.secrets.currentVersions(targets);
        const absent = targets.filter((n) => !current.has(n)).sort();
        if (absent.length > 0) {
          // Caught now rather than at the tenant's next trigger, which would refuse the run.
          return fail(
            'secret_missing',
            `${absent.join(', ')} ${absent.length === 1 ? 'has' : 'have'} no active version`,
          );
        }
        const before = await repos.secretBindings.replace(workflowId, tenant, bindings, actor);
        await recordAudit(repos.audit, source, {
          area: 'workflows',
          action: 'secret_bindings_set',
          targetType: 'workflow',
          targetId: workflowId,
          // Names only: a binding never holds a value.
          summary: { tenant, before, after: { ...bindings } },
        });
        return ok(await repos.secretBindings.list(workflowId));
      }),
  };
}
