import { createHash } from 'node:crypto';
import type { Environment } from '@relay/contract';
import type { AuditRepository, UnitOfWork, WorkflowRepository } from '@relay/db';
import {
  definitionConnectionNames,
  definitionSecretNames,
  type WorkflowDefinition,
} from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { canonicalJson } from '../lib/canonical-json.js';
import { literalCredentials, withoutTriggerSecret } from '../lib/promotion-definition.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export type EnvironmentName = Environment;

export interface PromotionRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getVersion'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** A published version ready to leave this deployment (REQ-590). */
export interface ExportedVersion {
  readonly environment: EnvironmentName;
  readonly workflowId: string;
  readonly version: number;
  readonly exportedAt: Date;
  readonly exportedBy: string;
  readonly definition: WorkflowDefinition;
  readonly definitionSha256: string;
  readonly secrets: readonly string[];
  readonly connections: readonly string[];
}

export interface PromotionService {
  environment(): EnvironmentName | null;
  exportVersion(
    workflowId: string,
    version: number,
    source: AuditSource,
  ): Promise<Result<ExportedVersion>>;
}

/** The sha256 of a definition's canonical JSON, as a bundle carries it. */
export const promotedSha256 = (def: WorkflowDefinition): string =>
  createHash('sha256').update(canonicalJson(def)).digest('hex');

/** Who acted, the way audit rows name them. */
const actorName = (s: AuditSource): string =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

/**
 * Promotion between deployments (REQ-590, D-1700). Each deployment serves one workspace (D1), so
 * a version moves as a bundle: the definition without its webhook secret, and the secret and
 * connection names it needs. Credentials held as values refuse the export.
 */
export function createPromotionService(deps: {
  readonly uow: UnitOfWork<PromotionRepositories>;
  readonly environment: EnvironmentName | null;
  readonly now?: () => Date;
}): PromotionService {
  const now = deps.now ?? (() => new Date());
  return {
    environment: () => deps.environment,

    async exportVersion(workflowId, version, source) {
      const environment = deps.environment;
      if (environment === null)
        return fail('environment_not_set', 'Set RELAY_ENVIRONMENT before exporting a promotion');
      return deps.uow.transaction(async ({ workflows, audit }) => {
        if ((await workflows.get(workflowId)) === null)
          return fail('not_found', `Workflow ${workflowId} not found`);
        const v = await workflows.getVersion(workflowId, version);
        if (v === null)
          return fail('not_found', `Workflow ${workflowId} has no version ${String(version)}`);
        const literals = literalCredentials(v.definition);
        const first = literals[0];
        if (first !== undefined)
          return fail(
            'promotion_refused',
            first.message,
            literals.map((l) => ({ code: 'promotion_refused', ...l })),
          );
        const definition = withoutTriggerSecret(v.definition);
        const exported: ExportedVersion = {
          environment,
          workflowId,
          version,
          exportedAt: now(),
          exportedBy: actorName(source),
          definition,
          definitionSha256: promotedSha256(definition),
          secrets: [
            ...new Set([
              ...definitionSecretNames(definition),
              ...(definition.trigger.signing_secret === undefined
                ? []
                : [definition.trigger.signing_secret]),
            ]),
          ].sort(),
          connections: [...definitionConnectionNames(definition)].sort(),
        };
        // The audit names the version and hash; the definition is in the version history already.
        await recordAudit(audit, source, {
          area: 'workflows',
          targetType: 'workflow',
          targetId: workflowId,
          action: 'promotion_exported',
          summary: {
            version,
            environment,
            definition_sha256: exported.definitionSha256,
          },
        });
        return ok(exported);
      });
    },
  };
}
