import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceRoleColumn } from '../schema/tables.js';

/** One open invite as the members page shows it (REQ-732). */
export interface OrgInviteRow {
  readonly id: string;
  readonly email: string;
  readonly orgRole: 'admin' | 'member';
  readonly workspaces: readonly {
    readonly workspaceId: string;
    readonly role: WorkspaceRoleColumn;
  }[];
  /** The inviter's display name, or "a member"; never an email. */
  readonly invitedBy: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/**
 * How an invite write went: `denied` (the caller is no owner or admin of the org), `member` (the
 * address already belongs to someone in it), `invalid_workspace` (outside the org, archived or
 * named twice) or `too_many` (200 open invites, or 100 made in the last hour).
 */
export type InviteWrite = 'done' | 'denied' | 'member' | 'invalid_workspace' | 'too_many';

/**
 * Org invites (REQ-732, D-2205). The table has no api grant; each call is an owner's function
 * that checks the caller's org role itself. Takes the caller's executor, so a create shares the
 * transaction that issues its link and queues its email.
 */
export interface OrgInviteRepository {
  /** Revokes an open invite to the same address in the org first. */
  create(
    userId: string,
    orgId: string,
    invite: {
      readonly id: string;
      readonly email: string;
      readonly orgRole: 'admin' | 'member';
      readonly workspaces: readonly {
        readonly workspaceId: string;
        readonly role: WorkspaceRoleColumn;
      }[];
      readonly expiresAt: Date;
    },
  ): Promise<InviteWrite>;
  /**
   * The invite transaction's first statement: one invite write per address, then per org, at a
   * time. Advisory locks before any row, as D-2212 orders them; the function takes the org one
   * again, which is a no-op inside the same transaction.
   */
  lockFor(orgId: string, email: string): Promise<void>;
  /** Open, unexpired invites, newest first, for the org's owners and admins; empty otherwise. */
  pending(userId: string, orgId: string): Promise<OrgInviteRow[]>;
  revoke(userId: string, orgId: string, inviteId: string): Promise<'done' | 'denied' | 'not_found'>;
  /** An open, unexpired invite as its link shows it (REQ-732 part two); null otherwise. */
  preview(inviteId: string): Promise<InvitePreviewRow | null>;
  /**
   * Joins the user to the invite's org with its roles; with `join` false only takes the locks and
   * checks (`ok`), so a plan check can run before the write. The caller holds `lockFor` first;
   * see `relay_accept_org_invite` (0196) for the answers.
   */
  accept(userId: string, inviteId: string, join: boolean): Promise<InviteAccept>;
}

/** What an invite link shows before anyone signs in; the inviter never by email. */
export interface InvitePreviewRow {
  readonly orgId: string;
  readonly orgName: string;
  readonly invitedBy: string;
  readonly email: string;
  readonly orgRole: 'admin' | 'member';
  readonly workspaces: readonly { readonly name: string; readonly role: WorkspaceRoleColumn }[];
  readonly expiresAt: Date;
  /** The org's oldest active workspace, which an accept's plan check reads the org through. */
  readonly anchorWorkspaceId: string | null;
}

export type InviteAccept = 'ok' | 'done' | 'gone' | 'unverified' | 'email_mismatch' | 'member';
const ACCEPTS: readonly InviteAccept[] = [
  'ok',
  'done',
  'gone',
  'unverified',
  'email_mismatch',
  'member',
];

function namedGrants(value: unknown): InvitePreviewRow['workspaces'] {
  if (!Array.isArray(value)) throw new Error('invite preview workspaces are not an array');
  return value.map((g: unknown) => {
    if (typeof g !== 'object' || g === null || !('name' in g) || !('role' in g)) {
      throw new Error('invite preview workspace is not {name, role}');
    }
    const { name, role } = g;
    if (typeof name !== 'string' || typeof role !== 'string') {
      throw new Error('invite preview workspace fields are not strings');
    }
    return { name, role: oneOf(ROLES, role) };
  });
}

const WRITES: readonly InviteWrite[] = [
  'done',
  'denied',
  'member',
  'invalid_workspace',
  'too_many',
];
const ROLES: readonly WorkspaceRoleColumn[] = ['owner', 'admin', 'editor', 'approver', 'viewer'];

function oneOf<T extends string>(allowed: readonly T[], value: string | undefined): T {
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new Error(`unexpected invite answer: ${String(value)}`);
  return found;
}

// The writing function stores [{workspace_id, role}] with roles from the table's set.
function grants(value: unknown): OrgInviteRow['workspaces'] {
  if (!Array.isArray(value)) throw new Error('invite workspaces are not an array');
  return value.map((g: unknown) => {
    if (typeof g !== 'object' || g === null || !('workspace_id' in g) || !('role' in g)) {
      throw new Error('invite workspace entry is not {workspace_id, role}');
    }
    const { workspace_id: workspaceId, role } = g;
    if (typeof workspaceId !== 'string' || typeof role !== 'string') {
      throw new Error('invite workspace fields are not strings');
    }
    return { workspaceId, role: oneOf(ROLES, role) };
  });
}

export function createOrgInviteRepository(db: Kysely<Database>): OrgInviteRepository {
  return {
    async create(userId, orgId, invite) {
      const workspaces = JSON.stringify(
        invite.workspaces.map((w) => ({ workspace_id: w.workspaceId, role: w.role })),
      );
      const res = await sql<{
        result: string;
      }>`SELECT relay_create_org_invite(${userId}, ${orgId}, ${invite.id}, ${invite.email}, ${invite.orgRole}, ${workspaces}::jsonb, ${invite.expiresAt}) AS result`.execute(
        db,
      );
      return oneOf(WRITES, res.rows[0]?.result);
    },
    async lockFor(orgId, email) {
      // Two statements, so the address lock is always taken first.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.invite_address:${email}`}, 0))`.execute(
        db,
      );
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.org_invites:${orgId}`}, 0))`.execute(
        db,
      );
    },
    async pending(userId, orgId) {
      const res = await sql<{
        id: string;
        email: string;
        org_role: string;
        workspaces: unknown;
        invited_by: string;
        created_at: Date;
        expires_at: Date;
      }>`SELECT * FROM relay_org_invites(${userId}, ${orgId})`.execute(db);
      return res.rows.map((r) => ({
        id: r.id,
        email: r.email,
        orgRole: oneOf(['admin', 'member'] as const, r.org_role),
        workspaces: grants(r.workspaces),
        invitedBy: r.invited_by,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      }));
    },
    async preview(inviteId) {
      const res = await sql<{
        org_id: string;
        org_name: string;
        invited_by: string;
        email: string;
        org_role: string;
        workspaces: unknown;
        expires_at: Date;
        anchor_workspace_id: string | null;
      }>`SELECT * FROM relay_invite_preview(${inviteId})`.execute(db);
      const r = res.rows[0];
      if (r === undefined) return null;
      return {
        orgId: r.org_id,
        orgName: r.org_name,
        invitedBy: r.invited_by,
        email: r.email,
        orgRole: oneOf(['admin', 'member'] as const, r.org_role),
        workspaces: namedGrants(r.workspaces),
        expiresAt: r.expires_at,
        anchorWorkspaceId: r.anchor_workspace_id,
      };
    },
    async accept(userId, inviteId, join) {
      const res = await sql<{
        result: string;
      }>`SELECT relay_accept_org_invite(${userId}, ${inviteId}, ${join}) AS result`.execute(db);
      return oneOf(ACCEPTS, res.rows[0]?.result);
    },
    async revoke(userId, orgId, inviteId) {
      const res = await sql<{
        result: string;
      }>`SELECT relay_revoke_org_invite(${userId}, ${orgId}, ${inviteId}) AS result`.execute(db);
      return oneOf(['done', 'denied', 'not_found'] as const, res.rows[0]?.result);
    },
  };
}
