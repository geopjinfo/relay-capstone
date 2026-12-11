import type {
  AccessRepository,
  AuditRepository,
  GrantRole,
  MembersRepository,
  UnitOfWork,
  UserRepository,
  WorkspaceRole,
} from '@relay/db';
import { CLI_SOURCE } from '../lib/audit-source.js';
import { recordAudit, type AuditedAction } from './audit.js';
import { LAST_OWNER, memberChangeDenied } from './members-service.js';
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

type Repos = {
  readonly users: UserRepository;
  readonly access: AccessRepository;
  /** The api's member queries: lock, last-owner count and invitation revoke (REQ-435). */
  readonly members: Pick<MembersRepository, 'lock' | 'member' | 'ownerCount' | 'consume'>;
  readonly audit: Pick<AuditRepository, 'append'>;
};

// A member is named by user id only: the email stays out of the audit trail (REQ-215).
const member = (userId: string, action: string, summary: AuditedAction['summary']) =>
  ({ area: 'members', action, targetType: 'user', targetId: userId, summary }) as const;

/**
 * The operator's way to change who may do what (REQ-213), run with the owner's database URL
 * until member management lands in the api (REQ-435). Each change is one transaction, and the
 * api reads roles on every request, so it applies to signed-in users at their next request.
 * Each change is audited as the system through the CLI, in the same transaction (REQ-215).
 */
export function createAccessAdminService(deps: {
  readonly uow: UnitOfWork<Repos>;
}): AccessAdminService {
  const withUser = (
    email: string,
    fn: (
      repos: Repos,
      userId: string,
      userEmail: string,
    ) => Promise<Result<{ readonly userId: string }>>,
  ): Promise<Result<{ readonly userId: string }>> =>
    deps.uow.transaction(async (repos) => {
      const user = await repos.users.findByEmail(email.trim());
      if (user === null) return fail('not_found', 'email: no user has it');
      return fn(repos, user.id, user.email);
    });

  /**
   * Takes the workspace membership lock, held to commit, then refuses a change that would leave
   * no enabled owner, as the api's member routes do.
   */
  async function lastOwner(
    members: Repos['members'],
    userId: string,
    after: WorkspaceRole | null,
  ): Promise<Result<null>> {
    await members.lock();
    const before = await members.member(userId);
    if (before === undefined || before.role !== 'owner' || after === 'owner') return ok(null);
    // The operator acts with an owner's authority, so only the last-owner rule can refuse.
    const denied = memberChangeDenied('owner', 'owner', after, await members.ownerCount(userId));
    return denied === null ? ok(null) : fail(denied, LAST_OWNER);
  }

  return {
    setRole: (email, role) =>
      withUser(email, async ({ access, members, audit }, userId) => {
        const refused = await lastOwner(members, userId, role);
        if (!refused.ok) return refused;
        await access.setRole(userId, role);
        await recordAudit(audit, CLI_SOURCE, member(userId, 'role_set', { after: { role } }));
        return ok({ userId });
      }),

    remove: (email) =>
      withUser(email, async ({ access, members, audit }, userId, userEmail) => {
        const refused = await lastOwner(members, userId, null);
        if (!refused.ok) return refused;
        if (!(await access.removeMember(userId))) {
          return fail('not_found', 'email: the user is not a member of this workspace');
        }
        await members.consume(userEmail.toLowerCase());
        await recordAudit(audit, CLI_SOURCE, member(userId, 'member_removed', {}));
        return ok({ userId });
      }),

    grant: (email, workflowId, role) =>
      withUser(email, async ({ access, audit }, userId) => {
        const outcome = await access.grant(userId, workflowId, role);
        if (outcome === 'not_member') {
          return fail('invalid_request', 'email: the user is not a member of this workspace');
        }
        if (outcome === 'no_workflow') {
          return fail('not_found', 'workflow: no such workflow in this workspace');
        }
        await recordAudit(
          audit,
          CLI_SOURCE,
          member(userId, 'grant_set', { workflow_id: workflowId, after: { role } }),
        );
        return ok({ userId });
      }),

    revoke: (email, workflowId) =>
      withUser(email, async ({ access, audit }, userId) => {
        if (!(await access.revokeGrant(userId, workflowId))) {
          return fail('not_found', 'workflow: the user has no grant on it');
        }
        await recordAudit(
          audit,
          CLI_SOURCE,
          member(userId, 'grant_revoked', { workflow_id: workflowId }),
        );
        return ok({ userId });
      }),
  };
}
