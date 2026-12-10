import type { AuditRepository, UnitOfWork, WorkspaceKeyRepository } from '@relay/db';
import { CLI_SOURCE } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';

export class UnknownOrgError extends Error {
  constructor(readonly orgId: string) {
    super(`there is no org ${orgId}`);
  }
}

export interface ShredRepositories {
  readonly workspaceKeys: WorkspaceKeyRepository;
  /** Each shred is recorded in the workspace it destroyed the key of (REQ-215). */
  readonly auditIn: (workspaceId: string) => AuditRepository;
}

/**
 * Crypto-shreds an org (REQ-763): destroys the data key of each of its workspaces in one
 * transaction, with an audit row per workspace in the same commit, and returns the workspaces
 * it shredded. Nothing sealed under those keys opens again. A second run shreds nothing.
 */
export async function shredOrgKeys(deps: {
  readonly uow: UnitOfWork<ShredRepositories>;
  readonly orgId: string;
}): Promise<readonly string[]> {
  return deps.uow
    .transaction(async ({ workspaceKeys, auditIn }) => {
      if (!(await workspaceKeys.orgExists(deps.orgId))) throw new UnknownOrgError(deps.orgId);
      const shredded = await workspaceKeys.shredOrg(deps.orgId);
      for (const workspaceId of shredded) {
        await recordAudit(auditIn(workspaceId), CLI_SOURCE, {
          area: 'secrets',
          action: 'key_shredded',
          targetType: 'workspace',
          targetId: workspaceId,
          summary: { org_id: deps.orgId },
        });
      }
      return { ok: true, value: shredded };
    })
    .then((r) => r.value);
}
