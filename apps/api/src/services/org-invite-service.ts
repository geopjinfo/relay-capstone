import { randomUUID } from 'node:crypto';
import type { InvitePreview, OrgInvite, OrgInviteCreate } from '@relay/contract';
import type {
  AccountTokenRepository,
  EmailOutboxRepository,
  InviteAccept,
  OrgInviteRepository,
  OrgInviteRow,
  OrgRepository,
  PlanUsageRepository,
  UnitOfWork,
} from '@relay/db';
import type { Logger } from '../observability/logger.js';
import { renderAccountEmail } from '../lib/account-email-templates.js';
import {
  ACCOUNT_TOKEN_TTL_SECONDS,
  accountTokens,
  hashAccountToken,
  type ResendPolicy,
} from './account-token-service.js';
import { planAdmits, type PlanRepositories, type PlanWarning } from './plan-gate.js';
import { fail, ok, type Result } from './result.js';

export interface OrgInviteRepositories {
  readonly invites: OrgInviteRepository;
  readonly tokens: Pick<AccountTokenRepository, 'issue' | 'spend' | 'issuedSince' | 'peek'>;
  readonly outbox: Pick<EmailOutboxRepository, 'enqueue'>;
}

/** An invite's or accept's transaction, in one of the org's workspaces so its plan can be read. */
export type InviteAcceptRepositories = OrgInviteRepositories &
  PlanRepositories & {
    readonly planUsage: Pick<PlanUsageRepository, 'used' | 'memberCounted'>;
  };

export interface OrgInviteService {
  /** `POST /orgs/{slug}/invites`: the invite, its 7-day link and its email, in one transaction. */
  invite(user: { id: string }, orgSlug: string, body: OrgInviteCreate): Promise<Result<OrgInvite>>;
  /** `DELETE /orgs/{slug}/invites/{id}`: the link stops working with the invite. */
  revoke(user: { id: string }, orgSlug: string, inviteId: string): Promise<Result<null>>;
  /** The open invites the members page lists, for the org's owners and admins. */
  pending(user: { id: string }, orgId: string): Promise<OrgInvite[]>;
  /** `GET /invites/{token}`: what the link shows before anyone signs in (part two). */
  preview(token: string): Promise<Result<InvitePreview>>;
  /** `POST /invites/{token}/accept`: the signed-in user joins with the invite's roles. */
  accept(user: { id: string }, token: string): Promise<Result<PlanWarning | null>>;
  /** The address an open invite was sent to, for sign-up from its link; null once it's gone. */
  invitedAddress(token: string): Promise<string | null>;
}

const GONE = 'This invite expired, was revoked or was already used';

const NO_ORG = 'Organization not found';
const ADMINS_ONLY = 'Only owners and admins of the organization manage its people';

export function inviteOut(row: OrgInviteRow): OrgInvite {
  return {
    id: row.id,
    email: row.email,
    org_role: row.orgRole,
    workspaces: row.workspaces.map((w) => ({ workspace_id: w.workspaceId, role: w.role })),
    invited_by: row.invitedBy,
    expires_at: row.expiresAt.toISOString(),
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * Org invites (REQ-732 part one, D-2205). The invite row, its `rly_inv_` link and the email all
 * commit together, so an invite never exists without its mail or the other way round. The link
 * is the account token store's (subject = the invite id); the invite row is what makes it worth
 * anything, so revoking or replacing the invite is enough to end the link.
 */
export function createOrgInviteService(deps: {
  readonly orgs: Pick<OrgRepository, 'orgBySlug' | 'anchorWorkspace'>;
  readonly uow: UnitOfWork<OrgInviteRepositories>;
  readonly publicUrl: string;
  readonly product?: string;
  readonly newInviteId?: () => string;
  /** Per invited address, across orgs: the account links' limits (D-2050). */
  readonly resendPolicy?: ResendPolicy;
  readonly now?: () => number;
  /**
   * The invite's and accept's transaction in `workspaceId`, one of the org's; with `planLimits`
   * its members count against the org's plan (REQ-752, D-2185).
   */
  readonly acceptUow: (workspaceId: string) => UnitOfWork<InviteAcceptRepositories>;
  readonly planLimits?: { readonly log: Logger };
}): OrgInviteService {
  const now = deps.now ?? Date.now;
  const links = { publicUrl: deps.publicUrl, product: deps.product ?? 'Relay' };
  const newInviteId = deps.newInviteId ?? (() => `inv_${randomUUID().replaceAll('-', '')}`);

  /** The live link's invite and how it shows; not found for anything else, which says nothing. */
  async function lookup(token: string) {
    const digest = hashAccountToken(token, 'invite');
    if (digest === null) return fail('not_found', GONE);
    const found = await deps.uow.transaction(async ({ tokens, invites }) => {
      const live = await tokens.peek(digest, 'invite');
      const preview = live === null ? null : await invites.preview(live.subject);
      return ok(live === null || preview === null ? null : { inviteId: live.subject, preview });
    });
    if (!found.ok || found.value === null) return fail('not_found', GONE);
    return ok({ ...found.value, digest });
  }

  async function adminOf(user: { id: string }, orgSlug: string) {
    const org = await deps.orgs.orgBySlug(user.id, orgSlug);
    if (org === null) return fail('not_found', NO_ORG);
    if (org.role === 'member') return fail('forbidden', ADMINS_ONLY);
    return ok(org);
  }

  return {
    async invite(user, orgSlug, body) {
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      const id = newInviteId();
      // The contract lowercases it; trimmed again so every limit and lookup sees one spelling.
      const email = body.email.trim().toLowerCase();
      // With plans on, the invite runs in one of the org's workspaces so the plan can be read.
      const anchor =
        deps.planLimits === undefined
          ? null
          : await deps.orgs.anchorWorkspace(user.id, org.value.orgId);
      const inTransaction = (
        work: (
          repos: OrgInviteRepositories,
          plan: InviteAcceptRepositories | null,
        ) => Promise<Result<OrgInvite>>,
      ) =>
        anchor === null
          ? deps.uow.transaction((repos) => work(repos, null))
          : deps.acceptUow(anchor).transaction((repos) => work(repos, repos));
      // A refusal below returns ok: false, which rolls back everything written before it.
      return inTransaction(async ({ invites, tokens, outbox }, plan) => {
        await invites.lockFor(org.value.orgId, email);
        // The org's own answers (role, workspaces, membership, its limits) come before the
        // address's link limit, so an existing member is already_member, not rate_limited.
        const written = await invites.create(user.id, org.value.orgId, {
          id,
          email,
          orgRole: body.org_role,
          workspaces: body.workspaces.map((w) => ({ workspaceId: w.workspace_id, role: w.role })),
          expiresAt: new Date(now() + ACCOUNT_TOKEN_TTL_SECONDS.invite * 1_000),
        });
        switch (written) {
          case 'denied':
            return fail('forbidden', ADMINS_ONLY);
          case 'member':
            return fail('already_member', 'That email already belongs to someone in the org');
          case 'invalid_workspace':
            return fail(
              'invalid_request',
              "workspaces: each must be one of the org's active workspaces, named once",
            );
          case 'too_many':
            return fail(
              'invite_limit_reached',
              'The org has too many open or recent invites; revoke some or try later',
            );
          case 'done':
            break;
        }
        // A full org sends no invite its people could never accept (REQ-752).
        if (plan !== null && deps.planLimits !== undefined) {
          const room = await planAdmits(plan, 'members', deps.planLimits.log);
          if (!room.ok) return room;
        }
        const allowed = await accountTokens.mayResend(
          tokens,
          { purpose: 'invite', subject: id, email },
          deps.resendPolicy,
        );
        if (!allowed.ok) {
          return {
            ok: false,
            error: {
              code: 'rate_limited',
              message: 'That address was invited too often; try again later',
              retryAfterSeconds: allowed.retryAfterSeconds,
            },
          };
        }
        const minted = await accountTokens.issue(tokens, {
          purpose: 'invite',
          subject: id,
          email,
        });
        const row = (await invites.pending(user.id, org.value.orgId)).find((i) => i.id === id);
        if (row === undefined) throw new Error('a new invite is missing from its own org');
        const mail = renderAccountEmail(
          {
            template: 'invite',
            token: minted.token,
            orgName: org.value.name,
            invitedBy: row.invitedBy,
            role: row.orgRole,
          },
          links,
        );
        await outbox.enqueue({
          id: `eml_${randomUUID()}`,
          template: 'invite',
          to: row.email,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        });
        return ok(inviteOut(row));
      });
    },

    async revoke(user, orgSlug, inviteId) {
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      return deps.uow.transaction(async ({ invites }) => {
        switch (await invites.revoke(user.id, org.value.orgId, inviteId)) {
          case 'denied':
            return fail('forbidden', ADMINS_ONLY);
          case 'not_found':
            return fail('not_found', 'Invite not found, or no longer open');
          case 'done':
            return ok(null);
        }
      });
    },

    async invitedAddress(token) {
      const found = await lookup(token);
      return found.ok ? found.value.preview.email : null;
    },

    async preview(token) {
      const found = await lookup(token);
      if (!found.ok) return found;
      const p = found.value.preview;
      return ok({
        org_name: p.orgName,
        invited_by: p.invitedBy,
        email: p.email,
        org_role: p.orgRole,
        workspaces: p.workspaces.map((w) => ({ name: w.name, role: w.role })),
        expires_at: p.expiresAt.toISOString(),
      });
    },

    async accept(user, token) {
      const found = await lookup(token);
      if (!found.ok) return found;
      const { inviteId, digest, preview } = found.value;
      const workspaceId = preview.anchorWorkspaceId;
      if (workspaceId === null) return fail('not_found', GONE);
      return deps.acceptUow(workspaceId).transaction(async (repos) => {
        // The same locks, in the same order, as an invite write to this address and org.
        await repos.invites.lockFor(preview.orgId, preview.email);
        const refused = (answer: InviteAccept) => {
          switch (answer) {
            case 'gone':
              return fail('not_found', GONE);
            case 'email_mismatch':
              return fail('forbidden', `Sign in as ${preview.email} to accept this invite`);
            case 'unverified':
              return fail('email_unverified', 'Verify your email address, then accept the invite');
            case 'member':
              return fail('already_member', 'You already belong to this organization');
            case 'ok':
            case 'done':
              return null;
          }
        };
        // Who may join is answered before the plan, so a full org says nothing to a stranger.
        const checked = refused(await repos.invites.accept(user.id, inviteId, false));
        if (checked !== null) return checked;
        const planned =
          deps.planLimits === undefined
            ? ok(null)
            : await planAdmits(repos, 'members', deps.planLimits.log, () =>
                repos.planUsage.memberCounted(user.id),
              );
        if (!planned.ok) return planned;
        const joined = refused(await repos.invites.accept(user.id, inviteId, true));
        if (joined !== null) return joined;
        // Spent last, inside the same transaction: any refusal above leaves the link usable.
        const spent = await repos.tokens.spend(digest, 'invite');
        if (!spent.ok || spent.token.subject !== inviteId) return fail('not_found', GONE);
        return planned;
      });
    },

    async pending(user, orgId) {
      const rows = await deps.uow.transaction(async ({ invites }) =>
        ok(await invites.pending(user.id, orgId)),
      );
      return rows.ok ? rows.value.map(inviteOut) : [];
    },
  };
}
