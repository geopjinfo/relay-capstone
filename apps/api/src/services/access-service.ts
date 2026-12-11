import type { AccessRepository, UnitOfWork } from '@relay/db';
import type { AccessResolver } from '../lib/permissions.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

/**
 * The reads behind a session's permission check (REQ-213). Each is its own short read-only
 * transaction acting in the served workspace, so row-level security holds it there (REQ-219);
 * a database failure surfaces as DatabaseFailureError, which the api answers with 503.
 */
export function createAccessService(deps: {
  readonly uow: UnitOfWork<{ readonly access: AccessRepository }>;
  readonly workspaceId: WorkspaceRef;
}): AccessResolver {
  return {
    // A getter, so the platform hook reads the request's workspace (REQ-711).
    get workspaceId() {
      return workspaceOf(deps.workspaceId);
    },
    async accessOf(userId) {
      const res = await deps.uow.transaction(async ({ access }) => ({
        ok: true,
        value: await access.accessOf(userId),
      }));
      return res.value;
    },
    async orgRoleOf(userId) {
      const res = await deps.uow.transaction(async ({ access }) => ({
        ok: true,
        value: await access.orgRoleOf(userId),
      }));
      return res.value;
    },
    async workflowOf(kind, id) {
      const res = await deps.uow.transaction(async ({ access }) => ({
        ok: true,
        value:
          kind === 'run' ? await access.workflowOfRun(id) : await access.workflowOfApproval(id),
      }));
      return res.value;
    },
  };
}
