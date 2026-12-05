import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** A Slack account: its workspace (team) and its user id there, as Slack's payload names them. */
export interface SlackAccount {
  readonly teamId: string;
  readonly userId: string;
}

export interface SlackLink extends SlackAccount {
  readonly linkedAt: Date;
}

/**
 * Which Relay user a Slack user decides as (REQ-461). An unlinked Slack user is offered a
 * one-time code; a signed-in Relay user spends it to link the two. Codes are kept as SHA-256
 * hashes, so the table alone can't link anyone.
 */
export interface SlackLinkRepository {
  /**
   * Stores a new code for the account, replacing any earlier unspent one, so each Slack user
   * holds at most one live code and a stream of clicks can't grow the table.
   */
  offerCode(codeHash: Buffer, account: SlackAccount, expiresAt: Date): Promise<void>;
  /**
   * Spends the code and links its account to `userId`, replacing an earlier link of that
   * account. Null when the code is unknown, spent or expired; nothing changes then.
   */
  redeem(codeHash: Buffer, userId: string): Promise<SlackAccount | null>;
  /** The Relay user the account is linked to, or null. */
  userFor(account: SlackAccount): Promise<string | null>;
  /** The user's links, oldest first. */
  linksOf(userId: string): Promise<readonly SlackLink[]>;
  /** Removes one of the user's links; false when the user had no such link. */
  unlink(userId: string, account: SlackAccount): Promise<boolean>;
}

export function createSlackLinkRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): SlackLinkRepository {
  const ws = scope.workspaceId;
  return {
    async offerCode(codeHash, account, expiresAt) {
      await db
        .deleteFrom('slack_link_codes')
        .where('workspace_id', '=', ws)
        .where('slack_team_id', '=', account.teamId)
        .where('slack_user_id', '=', account.userId)
        .where('used_at', 'is', null)
        .execute();
      await db
        .insertInto('slack_link_codes')
        .values({
          code_hash: codeHash,
          workspace_id: ws,
          slack_team_id: account.teamId,
          slack_user_id: account.userId,
          expires_at: expiresAt,
        })
        .execute();
    },

    async redeem(codeHash, userId) {
      // The conditional UPDATE is the spend: of two redeems of one code, only one gets the row.
      const spent = await db
        .updateTable('slack_link_codes')
        .set({ used_at: sql<Date>`now()` })
        .where('code_hash', '=', codeHash)
        .where('workspace_id', '=', ws)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(['slack_team_id', 'slack_user_id'])
        .executeTakeFirst();
      if (spent === undefined) return null;
      await db
        .insertInto('slack_user_links')
        .values({
          workspace_id: ws,
          slack_team_id: spent.slack_team_id,
          slack_user_id: spent.slack_user_id,
          user_id: userId,
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'slack_team_id', 'slack_user_id'])
            .doUpdateSet({ user_id: userId, linked_at: sql<Date>`now()` }),
        )
        .execute();
      return { teamId: spent.slack_team_id, userId: spent.slack_user_id };
    },

    async userFor(account) {
      const row = await db
        .selectFrom('slack_user_links')
        .select('user_id')
        .where('workspace_id', '=', ws)
        .where('slack_team_id', '=', account.teamId)
        .where('slack_user_id', '=', account.userId)
        .executeTakeFirst();
      return row?.user_id ?? null;
    },

    async linksOf(userId) {
      const rows = await db
        .selectFrom('slack_user_links')
        .select(['slack_team_id', 'slack_user_id', 'linked_at'])
        .where('workspace_id', '=', ws)
        .where('user_id', '=', userId)
        .orderBy('linked_at')
        .orderBy('slack_team_id')
        .orderBy('slack_user_id')
        .execute();
      return rows.map((r) => ({
        teamId: r.slack_team_id,
        userId: r.slack_user_id,
        linkedAt: r.linked_at,
      }));
    },

    async unlink(userId, account) {
      const res = await db
        .deleteFrom('slack_user_links')
        .where('workspace_id', '=', ws)
        .where('user_id', '=', userId)
        .where('slack_team_id', '=', account.teamId)
        .where('slack_user_id', '=', account.userId)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
  };
}
