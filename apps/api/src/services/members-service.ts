import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  InviteCreated,
  InviteWrite,
  WorkspaceMember,
  WorkspaceMembers,
  WorkspaceRole,
} from '@relay/contract';
import type {
  AccessRepository,
  AuditRepository,
  MembersRepository,
  SessionRepository,
  UnitOfWork,
} from '@relay/db';
import { auditSourceOf, type AuditSource, type AuthTrail } from '../lib/audit-source.js';
import { can, type Actor } from '../lib/permissions.js';
import { hashSessionToken } from '../lib/session-token.js';
import { recordAudit } from './audit.js';
import type { SessionLifetimes } from './login-service.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

type Repos = {
  access: Pick<AccessRepository, 'removeMember'>;
  members: MembersRepository;
  sessions: Pick<SessionRepository, 'findActive'>;
  audit: Pick<AuditRepository, 'append'>;
};

export function memberChangeDenied(
  actorRole: WorkspaceRole,
  before: WorkspaceRole | null,
  after: WorkspaceRole | null,
  ownerCount: number,
): 'forbidden' | 'revision_conflict' | null {
  if (actorRole !== 'owner' && (before === 'owner' || after === 'owner')) return 'forbidden';
  if (before === 'owner' && after !== 'owner' && ownerCount <= 1) return 'revision_conflict';
  return null;
}

const hashInvite = (token: string): Buffer => createHash('sha256').update(token).digest();
const roleDiff = (before: WorkspaceRole | null, after: WorkspaceRole | null) => ({
  before: before === null ? null : { role: before },
  after: after === null ? null : { role: after },
});

export interface MembersService {
  list(actor: Actor | undefined): Promise<Result<WorkspaceMembers>>;
  change(
    actor: Actor | undefined,
    source: AuditSource,
    userId: string,
    role: WorkspaceRole | null,
  ): Promise<Result<WorkspaceMember | undefined>>;
  issue(
    actor: Actor | undefined,
    source: AuditSource,
    invite: InviteWrite,
  ): Promise<Result<InviteCreated>>;
  accept(sessionToken: string, token: string, trail: AuthTrail): Promise<Result<WorkspaceMember>>;
}

export function createMembersService({
  workspaceId,
  uow,
  lifetimesFor,
}: {
  workspaceId: WorkspaceRef;
  uow: UnitOfWork<Repos>;
  lifetimesFor: () => Promise<SessionLifetimes>;
}): MembersService {
  function manage<T>(
    actor: Actor | undefined,
    write: boolean,
    run: (repos: Repos, current: WorkspaceMember) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const denied = () => fail('forbidden', 'Only admins and owners can manage members');
    if (actor?.kind !== 'session') return Promise.resolve(denied());
    return uow.transaction(async (repos) => {
      if (write) await repos.members.lock();
      // A different request may have changed the role after the platform hook ran.
      const current = await repos.members.member(actor.userId);
      if (
        current === undefined ||
        !can({ ...actor, role: current.role }, 'members:manage', {
          workspaceId: workspaceOf(workspaceId),
        })
      )
        return denied();
      return run(repos, current);
    });
  }

  return {
    list: (actor: Actor | undefined) =>
      manage<WorkspaceMembers>(actor, false, async ({ members }, current) =>
        ok({ current_user_id: current.user_id, members: await members.list() }),
      ),

    change: (
      actor: Actor | undefined,
      source: AuditSource,
      userId: string,
      role: WorkspaceRole | null,
    ) =>
      manage<WorkspaceMember | undefined>(
        actor,
        true,
        async ({ access, members, audit }, current) => {
          const before = await members.member(userId);
          if (before === undefined) return fail('not_found', 'Workspace member not found');
          const ownerCount =
            before.role === 'owner' && role !== 'owner' ? await members.ownerCount() : 0;
          const denied = memberChangeDenied(current.role, before.role, role, ownerCount);
          if (denied === 'forbidden')
            return fail(denied, 'Only owners can change workspace ownership');
          if (denied === 'revision_conflict')
            return fail(denied, 'The last owner cannot be removed or demoted');
          if (before.role === role) return ok(before);
          if (role === null) {
            const email = before.email.toLowerCase();
            const invite = await members.inviteForEmail(email);
            if (invite?.active === true && invite.role === 'owner' && current.role !== 'owner')
              return fail('forbidden', 'Only owners can invalidate an active owner invitation');
            await access.removeMember(userId);
            await members.consume(email);
          } else {
            await members.changeRole(userId, role);
          }
          await recordAudit(audit, source, {
            area: 'members',
            action: role === null ? 'member_removed' : 'role_set',
            targetType: 'user',
            targetId: userId,
            summary: roleDiff(before.role, role),
          });
          return ok(role === null ? undefined : { ...before, role });
        },
      ),

    issue: (actor: Actor | undefined, source: AuditSource, { email, role }: InviteWrite) =>
      manage(actor, true, async ({ members, audit }, current) => {
        if (memberChangeDenied(current.role, null, role, 0) !== null)
          return fail('forbidden', 'Only owners can invite another owner');
        if (await members.memberByEmail(email))
          return fail('revision_conflict', 'This email is already a member');
        const token = `rly_inv_${randomBytes(32).toString('base64url')}`;
        const previous = await members.inviteForEmail(email);
        if (previous?.active === true && previous.role === 'owner' && current.role !== 'owner')
          return fail('forbidden', 'Only owners can replace an active owner invitation');
        const invite = await members.issue({
          id: `inv_${randomUUID()}`,
          email,
          role,
          token_sha256: hashInvite(token),
        });
        const expires_at = invite.expires_at.toISOString();
        await recordAudit(audit, source, {
          area: 'members',
          action: 'invite_issued',
          targetType: 'invite',
          targetId: invite.id,
          summary: {
            before:
              previous === undefined
                ? null
                : {
                    id: previous.id,
                    role: previous.role,
                    expires_at: previous.expires_at.toISOString(),
                  },
            after: { role, expires_at },
          },
        });
        return ok({ id: invite.id, token, expires_at });
      }),

    async accept(sessionToken, token, trail) {
      const { idleSeconds, absoluteSeconds } = await lifetimesFor();
      return uow.transaction(async ({ audit, members, sessions }) => {
        const active = await sessions.findActive(
          hashSessionToken(sessionToken),
          idleSeconds,
          absoluteSeconds,
        );
        if (active === null) return fail('unauthorized', 'Missing or invalid session');
        const email = active.user.email.toLowerCase();
        const verified = active.verifiedEmail === email;
        if (!verified)
          return fail('forbidden', 'Sign in with the verified email on the invitation');
        await members.lock();
        const invite = await members.activeInvite(hashInvite(token));
        if (invite === undefined) return fail('not_found', 'Invitation is invalid or expired');
        if (email !== invite.email)
          return fail('forbidden', 'Sign in with the verified email on the invitation');
        const user_id = active.user.id;
        if (!(await members.add(user_id, invite.role)))
          return fail('revision_conflict', 'This account is already a member');
        await members.consume(email);
        await recordAudit(
          audit,
          {
            ...auditSourceOf(undefined, trail.requestId, trail.traceId),
            actorType: 'user',
            channel: 'console',
            actorId: user_id,
          },
          {
            area: 'members',
            action: 'invite_accepted',
            targetType: 'user',
            targetId: user_id,
            summary: { ...roleDiff(null, invite.role), invite_id: invite.id },
          },
        );
        return ok({ user_id, email: active.user.email, role: invite.role });
      });
    },
  };
}
