import { randomUUID } from 'node:crypto';
import type { OrgInvite, OrgInviteCreate } from '@relay/contract';
import type {
  AccountTokenRepository,
  EmailOutboxRepository,
  OrgInviteRepository,
  OrgInviteRow,
  OrgRepository,
  UnitOfWork,
} from '@relay/db';
import { renderAccountEmail } from './account-email-templates.js';
import {
  ACCOUNT_TOKEN_TTL_SECONDS,
  accountTokens,
  type ResendPolicy,
} from './account-token-service.js';
import { fail, ok, type Result } from './result.js';

export interface OrgInviteRepositories {
  readonly invites: OrgInviteRepository;
  readonly tokens: Pick<AccountTokenRepository, 'issue' | 'spend' | 'issuedSince'>;
  readonly outbox: Pick<EmailOutboxRepository, 'enqueue'>;
}

export interface OrgInviteService {
  /** `POST /orgs/{slug}/invites`: the invite, its 7-day link and its email, in one transaction. */
  invite(user: { id: string }, orgSlug: string, body: OrgInviteCreate): Promise<Result<OrgInvite>>;
  /** `DELETE /orgs/{slug}/invites/{id}`: the link stops working with the invite. */
  revoke(user: { id: string }, orgSlug: string, inviteId: string): Promise<Result<null>>;
  /** The open invites the members page lists, for the org's owners and admins. */
  pending(user: { id: string }, orgId: string): Promise<OrgInvite[]>;
}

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
  readonly orgs: Pick<OrgRepository, 'orgBySlug'>;
  readonly uow: UnitOfWork<OrgInviteRepositories>;
  readonly publicUrl: string;
  readonly product?: string;
  readonly newInviteId?: () => string;
  /** Per invited address, across orgs: the account links' limits (D-2050). */
  readonly resendPolicy?: ResendPolicy;
  readonly now?: () => number;
}): OrgInviteService {
  const now = deps.now ?? Date.now;
  const links = { publicUrl: deps.publicUrl, product: deps.product ?? 'Relay' };
  const newInviteId = deps.newInviteId ?? (() => `inv_${randomUUID().replaceAll('-', '')}`);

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
      // A refusal below returns ok: false, which rolls back everything written before it.
      return deps.uow.transaction(async ({ invites, tokens, outbox }) => {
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

    async pending(user, orgId) {
      const rows = await deps.uow.transaction(async ({ invites }) =>
        ok(await invites.pending(user.id, orgId)),
      );
      return rows.ok ? rows.value.map(inviteOut) : [];
    },
  };
}
