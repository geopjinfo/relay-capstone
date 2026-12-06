import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** How long a refresh lease lasts: longer than one token call with its timeout (D-1343). */
export const TOKEN_LEASE_SECONDS = 30;
/** A cached token with less than this left is refreshed rather than sent. */
export const TOKEN_MIN_REMAINING_SECONDS = 60;

/**
 * How long before expiry a token stops being sent: a minute, or half its life when it lives two
 * minutes or less, so a short-lived token is still shared rather than fetched by every step.
 */
export function refreshMarginSeconds(expiresInSeconds: number): number {
  return Math.min(TOKEN_MIN_REMAINING_SECONDS, Math.floor(expiresInSeconds / 2));
}

/** The cache row for one connection version, as the worker reads it at step time. */
export interface CachedToken {
  /** The sealed access token while it is before its refresh time, else null. */
  readonly fresh: Buffer | null;
  /** Another refresh holds the lease now. */
  readonly leaseHeld: boolean;
}

/**
 * The worker's OAuth2 token cache (REQ-466, D-1343). Every method is one statement, so the token
 * call itself always runs with no transaction open; the lease decides who makes it.
 */
export interface ConnectionTokenRepository {
  read(workspaceId: string, name: string, version: number): Promise<CachedToken | null>;
  /**
   * Takes the refresh lease when nobody holds a live one and no fresh token is stored. True when
   * this owner now holds it.
   */
  claim(workspaceId: string, name: string, version: number, owner: string): Promise<boolean>;
  /**
   * Stores a token and clears the lease, only while `owner` still holds it: a holder whose lease
   * ran out and was taken over stores nothing. True when stored.
   */
  store(
    workspaceId: string,
    name: string,
    version: number,
    owner: string,
    ciphertext: Buffer,
    expiresInSeconds: number,
  ): Promise<boolean>;
  /** Gives the lease back after a failed token call, so others needn't wait it out. */
  release(workspaceId: string, name: string, version: number, owner: string): Promise<void>;
  /**
   * Makes the stored token due now, only while it is still `sent`: the target refused it
   * (REQ-466 part three). A token another worker already replaced is left alone. True when it
   * changed the row.
   */
  expire(workspaceId: string, name: string, version: number, sent: Buffer): Promise<boolean>;
}

export function createConnectionTokenRepository(db: Kysely<Database>): ConnectionTokenRepository {
  return {
    async read(workspaceId, name, version) {
      const row = await db
        .selectFrom('connection_tokens')
        .select([
          sql<Buffer | null>`CASE WHEN refresh_at > now() THEN ciphertext END`.as('fresh'),
          sql<boolean>`coalesce(lease_expires_at > now(), false)`.as('lease_held'),
        ])
        .where('workspace_id', '=', workspaceId)
        .where('name', '=', name)
        .where('version', '=', version)
        .executeTakeFirst();
      return row === undefined ? null : { fresh: row.fresh, leaseHeld: row.lease_held };
    },

    async claim(workspaceId, name, version, owner) {
      const row = await db
        .insertInto('connection_tokens')
        .values({
          workspace_id: workspaceId,
          name,
          version,
          lease_owner: owner,
          lease_expires_at: sql<Date>`now() + make_interval(secs => ${TOKEN_LEASE_SECONDS})`,
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'name', 'version'])
            .doUpdateSet({
              lease_owner: owner,
              lease_expires_at: sql<Date>`now() + make_interval(secs => ${TOKEN_LEASE_SECONDS})`,
              updated_at: sql<Date>`now()`,
            })
            // The row lock this takes makes two claims queue, and the second sees the first's
            // lease: one winner.
            .where((eb) =>
              eb.or([
                eb('connection_tokens.lease_expires_at', 'is', null),
                eb('connection_tokens.lease_expires_at', '<=', sql<Date>`now()`),
              ]),
            )
            .where((eb) =>
              eb.or([
                eb('connection_tokens.refresh_at', 'is', null),
                eb('connection_tokens.refresh_at', '<=', sql<Date>`now()`),
              ]),
            ),
        )
        .returning('lease_owner')
        .executeTakeFirst();
      return row?.lease_owner === owner;
    },

    async store(workspaceId, name, version, owner, ciphertext, expiresInSeconds) {
      const res = await db
        .updateTable('connection_tokens')
        .set({
          ciphertext,
          expires_at: sql<Date>`now() + make_interval(secs => ${expiresInSeconds})`,
          refresh_at: sql<Date>`now() + make_interval(secs => ${expiresInSeconds - refreshMarginSeconds(expiresInSeconds)})`,
          lease_owner: null,
          lease_expires_at: null,
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', workspaceId)
        .where('name', '=', name)
        .where('version', '=', version)
        .where('lease_owner', '=', owner)
        .executeTakeFirst();
      return res.numUpdatedRows === 1n;
    },

    async release(workspaceId, name, version, owner) {
      await db
        .updateTable('connection_tokens')
        .set({ lease_owner: null, lease_expires_at: null, updated_at: sql<Date>`now()` })
        .where('workspace_id', '=', workspaceId)
        .where('name', '=', name)
        .where('version', '=', version)
        .where('lease_owner', '=', owner)
        .execute();
    },

    async expire(workspaceId, name, version, sent) {
      const res = await db
        .updateTable('connection_tokens')
        .set({ refresh_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
        .where('workspace_id', '=', workspaceId)
        .where('name', '=', name)
        .where('version', '=', version)
        .where('ciphertext', '=', sent)
        .where('refresh_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return res.numUpdatedRows === 1n;
    },
  };
}
