import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** An org's grant of read-only support access to the platform operator (REQ-781). */
export interface SupportGrant {
  readonly id: string;
  readonly grantedBy: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/**
 * The org's grants, written and read in one of its workspaces; row-level security holds every
 * call to the org of the transaction's workspace (REQ-781).
 */
export interface SupportGrantRepository {
  /** A grant for the scope's org, ending `hours` after the database's now. */
  create(id: string, grantedBy: string, hours: number): Promise<SupportGrant>;
  /** Neither revoked nor expired, latest expiry first. */
  listActive(): Promise<readonly SupportGrant[]>;
  /** Ends an active grant now; null when the org has no such active grant. */
  revoke(id: string, revokedBy: string): Promise<SupportGrant | null>;
  /** Whether the grant is still active, read in the caller's transaction. */
  isActive(id: string): Promise<boolean>;
}

const COLUMNS = ['id', 'granted_by', 'created_at', 'expires_at'] as const;
const toGrant = (r: {
  id: string;
  granted_by: string;
  created_at: Date;
  expires_at: Date;
}): SupportGrant => ({
  id: r.id,
  grantedBy: r.granted_by,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

export function createSupportGrantRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): SupportGrantRepository {
  const scopedOrg = db
    .selectFrom('workspaces')
    .select('org_id')
    .where('id', '=', scope.workspaceId);
  const active = () =>
    db
      .selectFrom('support_grants')
      .where('org_id', 'in', scopedOrg)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`);
  return {
    async create(id, grantedBy, hours) {
      const row = await db
        .insertInto('support_grants')
        .values({
          id,
          org_id: scopedOrg,
          granted_by: grantedBy,
          expires_at: sql<Date>`now() + make_interval(hours => ${z.int().min(1).max(168).parse(hours)})`,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return toGrant(row);
    },
    async listActive() {
      const rows = await active()
        .select(COLUMNS)
        .orderBy('expires_at', 'desc')
        .orderBy('id')
        .execute();
      return rows.map(toGrant);
    },
    async revoke(id, revokedBy) {
      const row = await db
        .updateTable('support_grants')
        .set({ revoked_at: sql<Date>`now()`, revoked_by: revokedBy })
        .where('id', '=', id)
        .where('org_id', 'in', scopedOrg)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : toGrant(row);
    },
    async isActive(id) {
      const row = await active().select('id').where('id', '=', id).executeTakeFirst();
      return row !== undefined;
    },
  };
}

/** An org's active grant as the operator finds it: the grant and the org's workspace ids. */
export interface SupportAccess {
  readonly grantId: string;
  readonly expiresAt: Date;
  readonly workspaceIds: readonly string[];
}

const accessRow = z.object({
  grant_id: z.string(),
  expires_at: z.date(),
  workspace_id: z.string().nullable(),
});

/**
 * The operator's way into an org (REQ-781): the definer function answers only while a grant is
 * active, and only ids, so the reads themselves still run as each workspace.
 */
export interface SupportAccessLookup {
  activeFor(orgId: string): Promise<SupportAccess | null>;
}

export function createSupportAccessLookup(db: Kysely<Database>): SupportAccessLookup {
  return {
    async activeFor(orgId) {
      const res = await sql`SELECT * FROM relay_support_access(${orgId})`.execute(db);
      const rows = res.rows.map((r) => accessRow.parse(r));
      const first = rows[0];
      if (first === undefined) return null;
      return {
        grantId: first.grant_id,
        expiresAt: first.expires_at,
        workspaceIds: rows.flatMap((r) => (r.workspace_id === null ? [] : [r.workspace_id])),
      };
    },
  };
}
