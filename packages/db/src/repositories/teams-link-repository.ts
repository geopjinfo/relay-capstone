import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** A Teams user: their Entra tenant and object id (`from.aadObjectId`), both lower-case GUIDs. */
export interface TeamsAccount {
  readonly tenantId: string;
  readonly aadObjectId: string;
}

export interface TeamsLinkPreview extends TeamsAccount {
  /** The Teams display name, plain text; display only. */
  readonly userName: string;
  readonly expiresAt: Date;
}

export interface TeamsLink extends TeamsAccount {
  readonly linkedAt: Date;
}

export interface TeamsRedeemed {
  readonly account: TeamsAccount;
  /** The Relay user the account was linked to before, when it moved; null otherwise. */
  readonly previousUserId: string | null;
}

/**
 * Which Relay user a Teams user decides as (REQ-462 part three), as REQ-461 does for Slack: an
 * unlinked Teams user is offered a one-time code, which a signed-in Relay user spends to link the
 * two. Codes are kept as SHA-256 hashes, so the table alone can't link anyone.
 */
export interface TeamsLinkRepository {
  /**
   * Stores a new code for the account, valid `ttlSeconds` by the database's clock, replacing any
   * unspent one in the same statement. Codes that ended over a day ago are swept first.
   */
  offerCode(
    codeHash: Buffer,
    account: TeamsAccount & { readonly userName: string },
    ttlSeconds: number,
  ): Promise<Date>;
  /** The unspent, unexpired code's account and name, without spending it; null otherwise. */
  preview(codeHash: Buffer): Promise<TeamsLinkPreview | null>;
  /** Spends the code and links its account to `userId`; null when unknown, spent or expired. */
  redeem(codeHash: Buffer, userId: string): Promise<TeamsRedeemed | null>;
  /** The Relay user the account is linked to, or null. */
  userFor(account: TeamsAccount): Promise<string | null>;
  /** The user's links, oldest first. */
  linksOf(userId: string): Promise<readonly TeamsLink[]>;
  /** Removes one of the user's links; false when the user had no such link. */
  unlink(userId: string, account: TeamsAccount): Promise<boolean>;
}

export function createTeamsLinkRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): TeamsLinkRepository {
  const ws = scope.workspaceId;
  return {
    async offerCode(codeHash, account, ttlSeconds) {
      await db
        .deleteFrom('teams_link_codes')
        .where('workspace_id', '=', ws)
        .where('expires_at', '<', sql<Date>`now() - interval '1 day'`)
        .execute();
      const expires = sql<Date>`now() + make_interval(secs => ${ttlSeconds}::integer)`;
      const row = await db
        .insertInto('teams_link_codes')
        .values({
          code_hash: codeHash,
          workspace_id: ws,
          tenant_id: account.tenantId,
          aad_object_id: account.aadObjectId,
          user_name: account.userName,
          expires_at: expires,
        })
        // The live-code index: a second offer for the same Teams user takes over its row.
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'tenant_id', 'aad_object_id'])
            .where('used_at', 'is', null)
            .doUpdateSet({
              code_hash: codeHash,
              user_name: account.userName,
              expires_at: expires,
              created_at: sql<Date>`now()`,
            }),
        )
        .returning('expires_at')
        .executeTakeFirstOrThrow();
      return row.expires_at;
    },

    async preview(codeHash) {
      const row = await db
        .selectFrom('teams_link_codes')
        .select(['tenant_id', 'aad_object_id', 'user_name', 'expires_at'])
        .where('code_hash', '=', codeHash)
        .where('workspace_id', '=', ws)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            tenantId: row.tenant_id,
            aadObjectId: row.aad_object_id,
            userName: row.user_name,
            expiresAt: row.expires_at,
          };
    },

    async redeem(codeHash, userId) {
      // The conditional UPDATE is the spend: of two redeems of one code, only one gets the row.
      const spent = await db
        .updateTable('teams_link_codes')
        .set({ used_at: sql<Date>`now()` })
        .where('code_hash', '=', codeHash)
        .where('workspace_id', '=', ws)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(['tenant_id', 'aad_object_id'])
        .executeTakeFirst();
      if (spent === undefined) return null;
      const account = { tenantId: spent.tenant_id, aadObjectId: spent.aad_object_id };
      // Who held the link before, for the audit row; the spend above already holds the live-code
      // row, so no other redeem of this account runs until this one commits.
      const before = await db
        .selectFrom('teams_user_links')
        .select('user_id')
        .where('workspace_id', '=', ws)
        .where('tenant_id', '=', account.tenantId)
        .where('aad_object_id', '=', account.aadObjectId)
        .forUpdate()
        .executeTakeFirst();
      await db
        .insertInto('teams_user_links')
        .values({
          workspace_id: ws,
          tenant_id: account.tenantId,
          aad_object_id: account.aadObjectId,
          user_id: userId,
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'tenant_id', 'aad_object_id'])
            .doUpdateSet({ user_id: userId, linked_at: sql<Date>`now()` }),
        )
        .execute();
      const previous = before?.user_id ?? null;
      return { account, previousUserId: previous === userId ? null : previous };
    },

    async userFor(account) {
      const row = await db
        .selectFrom('teams_user_links')
        .select('user_id')
        .where('workspace_id', '=', ws)
        .where('tenant_id', '=', account.tenantId)
        .where('aad_object_id', '=', account.aadObjectId)
        .executeTakeFirst();
      return row?.user_id ?? null;
    },

    async linksOf(userId) {
      const rows = await db
        .selectFrom('teams_user_links')
        .select(['tenant_id', 'aad_object_id', 'linked_at'])
        .where('workspace_id', '=', ws)
        .where('user_id', '=', userId)
        .orderBy('linked_at')
        .orderBy('tenant_id')
        .orderBy('aad_object_id')
        .execute();
      return rows.map((r) => ({
        tenantId: r.tenant_id,
        aadObjectId: r.aad_object_id,
        linkedAt: r.linked_at,
      }));
    },

    async unlink(userId, account) {
      const res = await db
        .deleteFrom('teams_user_links')
        .where('workspace_id', '=', ws)
        .where('user_id', '=', userId)
        .where('tenant_id', '=', account.tenantId)
        .where('aad_object_id', '=', account.aadObjectId)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
  };
}
