import type {
  AccessRepository,
  GrantRole,
  UnitOfWork,
  UserRepository,
  WorkspaceRole,
} from '@relay/db';
import { fail, ok, type Result } from './result.js';

export interface AccessAdminService {
  /** Makes the user a member of the workspace with `role`, or changes their role. */
  setRole(email: string, role: WorkspaceRole): Promise<Result<{ readonly userId: string }>>;
  /** Removes the user from the workspace, with every grant they held there. */
  remove(email: string): Promise<Result<{ readonly userId: string }>>;
  /** Raises a member to `role` on one workflow. */
  grant(
    email: string,
    workflowId: string,
    role: GrantRole,
  ): Promise<Result<{ readonly userId: string }>>;
  /** Takes back a member's grant on one workflow. */
  revoke(email: string, workflowId: string): Promise<Result<{ readonly userId: string }>>;
}

type Repos = { readonly users: UserRepository; readonly access: AccessRepository };

/**
 * The operator's way to change who may do what (REQ-213), run with the owner's database URL
 * until member management lands in the api (REQ-435). Each change is one transaction, and the
 * api reads roles on every request, so it applies to signed-in users at their next request.
 */
export function createAccessAdminService(deps: {
  readonly uow: UnitOfWork<Repos>;
}): AccessAdminService {
  const withUser = (
    email: string,
    fn: (repos: Repos, userId: string) => Promise<Result<{ readonly userId: string }>>,
  ): Promise<Result<{ readonly userId: string }>> =>
    deps.uow.transaction(async (repos) => {
      const user = await repos.users.findByEmail(email.trim());
      if (user === null) return fail('not_found', 'email: no user has it');
      return fn(repos, user.id);
    });

  return {
    setRole: (email, role) =>
      withUser(email, async ({ access }, userId) => {
        await access.setRole(userId, role);
        return ok({ userId });
      }),

    remove: (email) =>
      withUser(email, async ({ access }, userId) =>
        (await access.removeMember(userId))
          ? ok({ userId })
          : fail('not_found', 'email: the user is not a member of this workspace'),
      ),

    grant: (email, workflowId, role) =>
      withUser(email, async ({ access }, userId) => {
        const outcome = await access.grant(userId, workflowId, role);
        if (outcome === 'not_member') {
          return fail('invalid_request', 'email: the user is not a member of this workspace');
        }
        if (outcome === 'no_workflow') {
          return fail('not_found', 'workflow: no such workflow in this workspace');
        }
        return ok({ userId });
      }),

    revoke: (email, workflowId) =>
      withUser(email, async ({ access }, userId) =>
        (await access.revokeGrant(userId, workflowId))
          ? ok({ userId })
          : fail('not_found', 'workflow: the user has no grant on it'),
      ),
  };
}
