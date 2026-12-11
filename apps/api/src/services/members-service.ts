import { createHash, randomUUID } from 'node:crypto';
import { newToken } from '../lib/tokens.js';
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
  PlanUsageRepository,
  SessionRepository,
  UnitOfWork,
} from '@relay/db';
import { auditSourceOf, type AuditSource, type AuthTrail } from '../lib/audit-source.js';
import { can, type Actor } from '../lib/permissions.js';
import { hashSessionToken } from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { planAdmits, type PlanRepositories, type PlanWarning } from './plan-gate.js';
import type { SessionLifetimes } from './login-service.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

type Repos = {
  access: Pick<AccessRepository, 'removeMember'>;
  members: MembersRepository;
  sessions: Pick<SessionRepository, 'findActive'>;
  audit: Pick<AuditRepository, 'append'>;
  /** Read only with `planLimits` set. */
  planUsage?: Pick<PlanUsageRepository, 'used' | 'memberCounted'>;
} & Omit<PlanRepositories, 'planUsage'>;

/** A new member, with the plan warning when they leave the org at 80% or more (REQ-752). */
export type JoinedMember = WorkspaceMember & { readonly planWarning?: PlanWarning };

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

/** The answer when a change would leave no enabled owner, here and in `user-access`. */
export const LAST_OWNER = 'The last owner cannot be removed or demoted';

const NO_VERIFIED_SIGN_IN =
  'Invitations need OIDC or SAML sign-in, which proves the invitee owns the email: turn on RELAY_OIDC_LOGIN or RELAY_SAML_LOGIN, or add the person with user-access';

const hashInvite = (token: string): Buffer => createHash('sha256').update(token).digest();
const roleDiff = (before: WorkspaceRole | null, after: WorkspaceRole | null) => ({
  before: before === null ? null : { role: before },
  after: after === null ? null : { role: after },
});

function counted(repos: Repos, userId: string): Promise<boolean> {
  if (repos.planUsage === undefined) throw new Error('the plan repositories are not wired');
  return repos.planUsage.memberCounted(userId);
}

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
  accept(sessionToken: string, token: string, trail: AuthTrail): Promise<Result<JoinedMember>>;
}

export function createMembersService({
  workspaceId,
  uow,
  lifetimesFor,
  planLimits,
  verifiedSignIn,
}: {
  workspaceId: WorkspaceRef;
  uow: UnitOfWork<Repos>;
  lifetimesFor: () => Promise<SessionLifetimes>;
  /**
   * Whether any sign-in here can give a session a verified email, which acceptance needs.
   * Without one, issuing is refused, since no one could ever accept (REQ-435).
   */
  verifiedSignIn: boolean;
  /** Multi mode (REQ-752, D-2185): a person joining counts against the org plan's members. */
  planLimits?: { readonly log: Logger };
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
            before.role === 'owner' && role !== 'owner' ? await members.ownerCount(userId) : 0;
          const denied = memberChangeDenied(current.role, before.role, role, ownerCount);
          if (denied === 'forbidden')
            return fail(denied, 'Only owners can change workspace ownership');
          if (denied === 'revision_conflict') return fail(denied, LAST_OWNER);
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
      manage(actor, true, async (repos, current) => {
        const { members, audit } = repos;
        if (!verifiedSignIn) return fail('verified_sign_in_not_configured', NO_VERIFIED_SIGN_IN);
        if (memberChangeDenied(current.role, null, role, 0) !== null)
          return fail('forbidden', 'Only owners can invite another owner');
        if (await members.memberByEmail(email))
          return fail('revision_conflict', 'This email is already a member');
        // An invite no one could accept is refused now rather than at the link (D-2185).
        if (planLimits !== undefined) {
          const planned = await planAdmits(repos, 'members', planLimits.log);
          if (!planned.ok) return planned;
        }
        const token = newToken(32, 'rly_inv_');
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
      return uow.transaction(async (repos): Promise<Result<JoinedMember>> => {
        const { audit, members, sessions } = repos;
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
        // Held at accept as well as at issue: the org may have filled since the invite was sent.
        const planned =
          planLimits === undefined
            ? ok(null)
            : await planAdmits(repos, 'members', planLimits.log, () => counted(repos, user_id));
        if (!planned.ok) return planned;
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
        const joined = { user_id, email: active.user.email, role: invite.role };
        return ok(planned.value === null ? joined : { ...joined, planWarning: planned.value });
      });
    },
  };
}
