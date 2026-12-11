import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceRoleColumn } from '../schema/tables.js';

export type OrgRoleColumn = 'owner' | 'admin' | 'member';

/** One org the user belongs to, with the workspaces in it where they hold a role (REQ-731). */
export interface MyOrg {
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly role: OrgRoleColumn;
  readonly personal: boolean;
  readonly workspaces: readonly MyWorkspace[];
}

export interface MyWorkspace {
  readonly workspaceId: string;
  readonly slug: string;
  readonly name: string;
  readonly role: WorkspaceRoleColumn;
  readonly archived: boolean;
  /** The workspace the user last acted in, at most one across every org. */
  readonly lastUsed: boolean;
}

/** The org a slug names, seen by one of its members (REQ-730). */
export interface OrgAccess {
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly role: OrgRoleColumn;
  readonly personal: boolean;
}

/** A workspace on the org's workspaces page (REQ-730). */
export interface OrgWorkspaceRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly members: number;
  readonly runsThisPeriod: number;
  readonly archived: boolean;
  readonly createdAt: Date;
}

/**
 * How a create or change went: `slug_taken` is the slug's unique index refusing it, `limit` a
 * caller who already owns the most orgs one account may, and `last_active` an archive that would
 * leave the org no active workspace, and `default_workspace` an archive of the install's default
 * workspace.
 */
export type SpaceWrite =
  'done' | 'denied' | 'slug_taken' | 'limit' | 'last_active' | 'default_workspace';

/** One org member as the members page shows them (REQ-733). */
export interface OrgMemberRow {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly orgRole: OrgRoleColumn;
  readonly joinedAt: Date;
  readonly totpEnabled: boolean;
  /** Their roles in the org's workspaces, by workspace id. */
  readonly workspaces: readonly {
    readonly workspaceId: string;
    readonly role: WorkspaceRoleColumn;
  }[];
}

/**
 * How a member change went: `denied` (the caller lacks the org role for it), `not_member`,
 * `protected` (the owner, or the caller acting on themselves where that isn't allowed),
 * `invalid_workspace` (a workspace outside the org, or one named twice) or `last_owner` (a
 * workspace would be left with no owner).
 */
export type MemberWrite =
  'done' | 'denied' | 'not_member' | 'protected' | 'invalid_workspace' | 'last_owner';

/** Why a removal would be refused (REQ-733); null when it would go through. */
export type RemovalBlock = 'not_member' | 'protected' | 'last_owner';

/** What removing one member would do (D-2404); `denied` for anyone but owners and admins. */
export interface RemovalImpactRow {
  readonly blocked: RemovalBlock | null;
  /** Their API keys in the org that would stop working. */
  readonly apiKeys: number;
  /** Waiting gates whose policy names them and that they haven't voted on. */
  readonly approvalsNamed: number;
  /** Of those, the ones the remaining named people can no longer bring to the count. */
  readonly approvalsStalled: number;
  /** Waiting gates they already voted on; the votes stay counted. */
  readonly approvalsVoted: number;
}

export type UndoRemoval = 'done' | 'denied' | 'not_found' | 'already_member';

/** A field left undefined is kept as it is. */
export interface SpaceChange {
  readonly name?: string | undefined;
  readonly slug?: string | undefined;
  readonly personal?: false | undefined;
}

/**
 * Org-level reads for a signed-in user. They cross workspaces, which the api role's row policies
 * don't allow, so each goes through an owner's function that returns only that user's own orgs
 * (0143). Not workspace-scoped: the caller passes the session's user id.
 */
export interface OrgRepository {
  /** Every org the user belongs to, by name, each with their workspaces in it by name. */
  myOrgs(userId: string): Promise<MyOrg[]>;
  /** The org `slug` names when the user is an org member of it, else null. */
  orgBySlug(userId: string, slug: string): Promise<OrgAccess | null>;
  /**
   * Whether an org slug (install-wide) or a workspace slug (within `orgId`) is in use. A
   * workspace slug is answered only to the org's owners and admins; anyone else hears false.
   */
  slugTaken(userId: string, kind: 'org', slug: string): Promise<boolean>;
  slugTaken(userId: string, kind: 'workspace', slug: string, orgId: string): Promise<boolean>;
  /** Remembers the workspace a member last acted in; a non-member's is ignored. */
  touchWorkspace(userId: string, workspaceId: string): Promise<void>;
  /** The org's workspaces by name, for any org member; empty for anyone else. */
  workspaces(userId: string, orgId: string): Promise<OrgWorkspaceRow[]>;
  /** One workspace id of the org for its owners and admins to act in; null for anyone else. */
  anchorWorkspace(userId: string, orgId: string): Promise<string | null>;
  /** A new org owned by the user on the free plan, with a first workspace `default` they own. */
  createOrg(
    userId: string,
    org: { id: string; name: string; slug: string; workspaceId: string },
  ): Promise<SpaceWrite>;
  /** `denied` when the user doesn't own or administer the org. */
  createWorkspace(
    userId: string,
    orgId: string,
    workspace: { id: string; name: string; slug: string },
  ): Promise<SpaceWrite>;
  /** `denied` when the user doesn't own or administer the org. */
  updateOrg(userId: string, orgId: string, change: SpaceChange): Promise<SpaceWrite>;
  /**
   * Renames, re-slugs, archives or restores a workspace named by its slug in an org the user
   * owns or administers; `denied` when there is no such workspace for this user, `last_active`
   * when it is the org's only active one and the change archives it.
   */
  updateWorkspace(
    userId: string,
    orgId: string,
    workspaceSlug: string,
    change: SpaceChange & { readonly archived?: boolean },
  ): Promise<SpaceWrite>;
  /**
   * The org's members by email, for its owners and admins; empty for anyone else. Someone with
   * a role in one of its workspaces but no org row counts as a plain member.
   */
  members(userId: string, orgId: string): Promise<OrgMemberRow[]>;
  /**
   * Another member's org role (admin or member) and, when given, their exact roles in the
   * org's workspaces. Never the owner's or the caller's own.
   */
  updateMember(
    userId: string,
    orgId: string,
    targetId: string,
    change: {
      readonly orgRole?: 'admin' | 'member' | undefined;
      readonly workspaces?:
        readonly { readonly workspaceId: string; readonly role: WorkspaceRoleColumn }[] | undefined;
    },
  ): Promise<MemberWrite>;
  /**
   * Removes a member (or the caller, leaving) from the org and its workspaces and revokes the
   * API keys they made there; `last_owner` while they own a workspace of the org alone.
   */
  removeMember(userId: string, orgId: string, targetId: string): Promise<MemberWrite>;
  /** Makes another member the owner; the caller, who must own the org, becomes an admin. */
  transferOrg(userId: string, orgId: string, targetId: string): Promise<MemberWrite>;
  /** Asked by the remove dialog before a removal; also open to the member leaving. */
  removalImpact(
    userId: string,
    orgId: string,
    targetId: string,
  ): Promise<RemovalImpactRow | 'denied'>;
  /** Puts back the latest removal of the target made in the last 15 minutes (D-2404). */
  undoRemoval(userId: string, orgId: string, targetId: string): Promise<UndoRemoval>;
}

const ORG_ROLES: readonly OrgRoleColumn[] = ['owner', 'admin', 'member'];
const WORKSPACE_ROLES: readonly WorkspaceRoleColumn[] = [
  'owner',
  'admin',
  'editor',
  'approver',
  'viewer',
];

// The tables' CHECK constraints keep roles inside these sets; this narrows the type.
function orgRole(value: string): OrgRoleColumn {
  const role = ORG_ROLES.find((r) => r === value);
  if (role === undefined) throw new Error(`unknown org role ${value}`);
  return role;
}

function workspaceRole(value: string): WorkspaceRoleColumn {
  const role = WORKSPACE_ROLES.find((r) => r === value);
  if (role === undefined) throw new Error(`unknown workspace role ${value}`);
  return role;
}

interface MyOrgRow {
  org_id: string;
  org_slug: string;
  org_name: string;
  org_role: string;
  personal: boolean;
  workspace_id: string | null;
  workspace_slug: string | null;
  workspace_name: string | null;
  workspace_role: string | null;
  archived: boolean | null;
  last_used: boolean | null;
}

function groupOrgs(rows: readonly MyOrgRow[]): MyOrg[] {
  const orgs = new Map<string, { org: Omit<MyOrg, 'workspaces'>; workspaces: MyWorkspace[] }>();
  for (const r of rows) {
    let entry = orgs.get(r.org_id);
    if (entry === undefined) {
      entry = {
        org: {
          orgId: r.org_id,
          slug: r.org_slug,
          name: r.org_name,
          role: orgRole(r.org_role),
          personal: r.personal,
        },
        workspaces: [],
      };
      orgs.set(r.org_id, entry);
    }
    if (
      r.workspace_id !== null &&
      r.workspace_slug !== null &&
      r.workspace_name !== null &&
      r.workspace_role !== null
    ) {
      entry.workspaces.push({
        workspaceId: r.workspace_id,
        slug: r.workspace_slug,
        name: r.workspace_name,
        role: workspaceRole(r.workspace_role),
        archived: r.archived === true,
        lastUsed: r.last_used === true,
      });
    }
  }
  return [...orgs.values()].map(({ org, workspaces }) => ({ ...org, workspaces }));
}

const SLUG_INDEXES: ReadonlySet<unknown> = new Set([
  'organizations_slug_key',
  'workspaces_org_slug_key',
]);

// Only the slug indexes mean "taken"; any other unique violation (an id, a membership) is a bug
// and stays an error.
function isSlugClash(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === '23505' &&
    'constraint' in err &&
    SLUG_INDEXES.has(err.constraint)
  );
}

const WRITE_RESULTS: readonly SpaceWrite[] = [
  'done',
  'denied',
  'slug_taken',
  'limit',
  'last_active',
  'default_workspace',
];

function spaceWrite(value: unknown): SpaceWrite {
  const found = WRITE_RESULTS.find((w) => w === value);
  if (found === undefined) throw new Error(`unexpected org write result ${String(value)}`);
  return found;
}

/** Runs a write, answering `slug_taken` for the slug indexes' unique violation. */
async function slugWrite(run: () => Promise<SpaceWrite | boolean>): Promise<SpaceWrite> {
  try {
    const res = await run();
    if (typeof res === 'boolean') return res ? 'done' : 'denied';
    return res;
  } catch (err) {
    if (isSlugClash(err)) return 'slug_taken';
    throw err;
  }
}

const MEMBER_RESULTS: readonly MemberWrite[] = [
  'done',
  'denied',
  'not_member',
  'protected',
  'invalid_workspace',
  'last_owner',
];

function removalBlock(value: string | null): RemovalBlock | null {
  if (value === null || value === 'not_member' || value === 'protected' || value === 'last_owner') {
    return value;
  }
  throw new Error(`unexpected removal block ${value}`);
}

function memberWrite(value: unknown): MemberWrite {
  const found = MEMBER_RESULTS.find((w) => w === value);
  if (found === undefined) throw new Error(`unexpected member write result ${String(value)}`);
  return found;
}

// The function builds this array itself; anything else is a broken function, not data to guess.
function memberWorkspaces(value: unknown): OrgMemberRow['workspaces'] {
  if (!Array.isArray(value)) throw new Error('member workspaces is not an array');
  return value.map((v: unknown) => {
    if (typeof v !== 'object' || v === null || !('workspace_id' in v) || !('role' in v)) {
      throw new Error('member workspace is not {workspace_id, role}');
    }
    const { workspace_id: workspaceId, role } = v;
    if (typeof workspaceId !== 'string' || typeof role !== 'string') {
      throw new Error('member workspace fields are not strings');
    }
    return { workspaceId, role: workspaceRole(role) };
  });
}

export function createOrgRepository(db: Kysely<Database>): OrgRepository {
  async function slugTaken(
    userId: string,
    kind: 'org' | 'workspace',
    slug: string,
    orgId?: string,
  ): Promise<boolean> {
    const res = await sql<{
      taken: boolean | null;
    }>`SELECT relay_slug_taken(${userId}, ${kind}, ${slug}, ${orgId ?? null}) AS taken`.execute(db);
    const taken = res.rows[0]?.taken;
    // NULL means the function didn't know the kind; reading it as free would be a guess.
    if (taken === null || taken === undefined) throw new Error(`no slug answer for kind ${kind}`);
    return taken;
  }
  return {
    async myOrgs(userId) {
      const res = await sql<MyOrgRow>`SELECT * FROM relay_my_orgs(${userId})`.execute(db);
      return groupOrgs(res.rows);
    },
    async orgBySlug(userId, slug) {
      const res = await sql<{
        org_id: string;
        org_slug: string;
        org_name: string;
        org_role: string;
        personal: boolean;
      }>`SELECT * FROM relay_org_access(${userId}, ${slug})`.execute(db);
      const row = res.rows[0];
      if (row === undefined) return null;
      return {
        orgId: row.org_id,
        slug: row.org_slug,
        name: row.org_name,
        role: orgRole(row.org_role),
        personal: row.personal,
      };
    },
    slugTaken,
    async touchWorkspace(userId, workspaceId) {
      await sql`SELECT relay_touch_workspace(${userId}, ${workspaceId})`.execute(db);
    },
    async workspaces(userId, orgId) {
      const res = await sql<{
        id: string;
        slug: string;
        name: string;
        members: number;
        runs_this_period: number;
        archived: boolean;
        created_at: Date;
      }>`SELECT * FROM relay_org_workspaces(${userId}, ${orgId})`.execute(db);
      return res.rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        members: r.members,
        runsThisPeriod: r.runs_this_period,
        archived: r.archived,
        createdAt: r.created_at,
      }));
    },
    async anchorWorkspace(userId, orgId) {
      const res = await sql<{
        id: string | null;
      }>`SELECT relay_org_anchor_workspace(${userId}, ${orgId}) AS id`.execute(db);
      return res.rows[0]?.id ?? null;
    },
    createOrg: (userId, org) =>
      slugWrite(async () => {
        const res = await sql<{
          result: string;
        }>`SELECT relay_create_org(${userId}, ${org.id}, ${org.name}, ${org.slug}, ${org.workspaceId}) AS result`.execute(
          db,
        );
        return spaceWrite(res.rows[0]?.result);
      }),
    createWorkspace: (userId, orgId, workspace) =>
      slugWrite(async () => {
        const res = await sql<{
          made: boolean;
        }>`SELECT relay_create_workspace(${userId}, ${orgId}, ${workspace.id}, ${workspace.name}, ${workspace.slug}) AS made`.execute(
          db,
        );
        return res.rows[0]?.made === true;
      }),
    updateOrg: (userId, orgId, change) =>
      slugWrite(async () => {
        const res = await sql<{
          changed: boolean;
        }>`SELECT relay_update_org(${userId}, ${orgId}, ${change.name ?? null},
             ${change.slug ?? null}, ${change.personal ?? null}) AS changed`.execute(db);
        return res.rows[0]?.changed === true;
      }),
    updateWorkspace: (userId, orgId, workspaceSlug, change) =>
      slugWrite(async () => {
        const res = await sql<{
          result: string;
        }>`SELECT relay_update_workspace(${userId}, ${orgId}, ${workspaceSlug}, ${change.name ?? null}, ${change.slug ?? null}, ${change.archived ?? null}) AS result`.execute(
          db,
        );
        return spaceWrite(res.rows[0]?.result);
      }),
    async members(userId, orgId) {
      const res = await sql<{
        user_id: string;
        email: string;
        display_name: string | null;
        org_role: string;
        joined_at: Date;
        totp_enabled: boolean;
        workspaces: unknown;
      }>`SELECT * FROM relay_org_members(${userId}, ${orgId})`.execute(db);
      return res.rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        displayName: r.display_name,
        orgRole: orgRole(r.org_role),
        joinedAt: r.joined_at,
        totpEnabled: r.totp_enabled,
        workspaces: memberWorkspaces(r.workspaces),
      }));
    },
    async updateMember(userId, orgId, targetId, change) {
      const workspaces =
        change.workspaces === undefined
          ? null
          : JSON.stringify(
              change.workspaces.map((w) => ({ workspace_id: w.workspaceId, role: w.role })),
            );
      const res = await sql<{
        result: string;
      }>`SELECT relay_update_org_member(${userId}, ${orgId}, ${targetId}, ${change.orgRole ?? null}, ${workspaces}::jsonb) AS result`.execute(
        db,
      );
      return memberWrite(res.rows[0]?.result);
    },
    async removeMember(userId, orgId, targetId) {
      const res = await sql<{
        result: string;
      }>`SELECT relay_remove_org_member(${userId}, ${orgId}, ${targetId}) AS result`.execute(db);
      return memberWrite(res.rows[0]?.result);
    },
    async removalImpact(userId, orgId, targetId) {
      const res = await sql<{
        allowed: boolean | null;
        blocked: string | null;
        api_keys: number;
        approvals_named: number;
        approvals_stalled: number;
        approvals_voted: number;
      }>`SELECT * FROM relay_org_member_removal_impact(${userId}, ${orgId}, ${targetId})`.execute(
        db,
      );
      const row = res.rows[0];
      if (row?.allowed !== true) return 'denied';
      return {
        blocked: removalBlock(row.blocked),
        apiKeys: row.api_keys,
        approvalsNamed: row.approvals_named,
        approvalsStalled: row.approvals_stalled,
        approvalsVoted: row.approvals_voted,
      };
    },
    async undoRemoval(userId, orgId, targetId) {
      const res = await sql<{
        result: string;
      }>`SELECT relay_undo_org_member_removal(${userId}, ${orgId}, ${targetId}) AS result`.execute(
        db,
      );
      const r = res.rows[0]?.result;
      if (r === 'done' || r === 'denied' || r === 'not_found' || r === 'already_member') return r;
      throw new Error(`unexpected undo result ${String(r)}`);
    },
    async transferOrg(userId, orgId, targetId) {
      const res = await sql<{
        result: string;
      }>`SELECT relay_transfer_org(${userId}, ${orgId}, ${targetId}) AS result`.execute(db);
      return memberWrite(res.rows[0]?.result);
    },
  };
}
