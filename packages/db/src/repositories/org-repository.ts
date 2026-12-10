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

/** How a create or change went; `slug_taken` is the slug's unique index refusing it. */
export type SpaceWrite = 'done' | 'denied' | 'slug_taken';

/** A field left undefined is kept as it is. */
export interface SpaceChange {
  readonly name?: string | undefined;
  readonly slug?: string | undefined;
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
  /** A new org owned by the user, with a first workspace `default` they own. */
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
   * owns or administers; `denied` when there is no such workspace for this user.
   */
  updateWorkspace(
    userId: string,
    orgId: string,
    workspaceSlug: string,
    change: SpaceChange & { readonly archived?: boolean },
  ): Promise<SpaceWrite>;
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

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === '23505';
}

/** Runs a write, answering `slug_taken` for the slug indexes' unique violation. */
async function slugWrite(run: () => Promise<boolean>): Promise<SpaceWrite> {
  try {
    return (await run()) ? 'done' : 'denied';
  } catch (err) {
    if (isUniqueViolation(err)) return 'slug_taken';
    throw err;
  }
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
    createOrg: (userId, org) =>
      slugWrite(async () => {
        await sql`SELECT relay_create_org(${userId}, ${org.id}, ${org.name}, ${org.slug}, ${org.workspaceId})`.execute(
          db,
        );
        return true;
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
        }>`SELECT relay_update_org(${userId}, ${orgId}, ${change.name ?? null}, ${change.slug ?? null}) AS changed`.execute(
          db,
        );
        return res.rows[0]?.changed === true;
      }),
    updateWorkspace: (userId, orgId, workspaceSlug, change) =>
      slugWrite(async () => {
        const res = await sql<{
          id: string | null;
        }>`SELECT relay_update_workspace(${userId}, ${orgId}, ${workspaceSlug}, ${change.name ?? null}, ${change.slug ?? null}, ${change.archived ?? null}) AS id`.execute(
          db,
        );
        return (res.rows[0]?.id ?? null) !== null;
      }),
  };
}
