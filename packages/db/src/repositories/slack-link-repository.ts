import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** A Slack account: its workspace (team) and its user id there, as Slack's payload names them. */
export interface SlackAccount {
  readonly teamId: string;
  readonly userId: string;
}

/** What a person sees before linking: whose Slack account a code would join to theirs. */
export interface SlackAccountNames {
  /** Slack's username, already reduced to `[A-Za-z0-9._-]`; display only. */
  readonly userName: string;
  /** The Slack workspace's domain, `[a-z0-9-]`; display only. */
  readonly teamDomain: string;
}

export interface SlackLinkPreview extends SlackAccount, SlackAccountNames {
  readonly expiresAt: Date;
}

export interface SlackLink extends SlackAccount {
  readonly linkedAt: Date;
}

export interface SlackRedeemed {
  readonly account: SlackAccount;
  /** The Relay user the account was linked to before, when it moved; null otherwise. */
  readonly previousUserId: string | null;
}

/**
 * Which Relay user a Slack user decides as (REQ-461). An unlinked Slack user is offered a
 * one-time code; a signed-in Relay user spends it to link the two. Codes are kept as SHA-256
 * hashes, so the table alone can't link anyone.
 */
export interface SlackLinkRepository {
  /**
   * Stores a new code for the account, valid `ttlSeconds` by the database's clock, replacing any
   * unspent one in the same statement, so each Slack user holds at most one live code. Codes that
   * ended over a day ago are swept first. Returns when the new code expires.
   */
  offerCode(
    codeHash: Buffer,
    account: SlackAccount & SlackAccountNames,
    ttlSeconds: number,
  ): Promise<Date>;
  /** The unspent, unexpired code's account and names, without spending it; null otherwise. */
  preview(codeHash: Buffer): Promise<SlackLinkPreview | null>;
  /**
   * Spends the code and links its account to `userId`, replacing an earlier link of that
   * account. Null when the code is unknown, spent or expired; nothing changes then.
   */
  redeem(codeHash: Buffer, userId: string): Promise<SlackRedeemed | null>;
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
    async offerCode(codeHash, account, ttlSeconds) {
      await db
        .deleteFrom('slack_link_codes')
        .where('workspace_id', '=', ws)
        .where('expires_at', '<', sql<Date>`now() - interval '1 day'`)
        .execute();
      const expires = sql<Date>`now() + make_interval(secs => ${ttlSeconds}::integer)`;
      const row = await db
        .insertInto('slack_link_codes')
        .values({
          code_hash: codeHash,
          workspace_id: ws,
          slack_team_id: account.teamId,
          slack_user_id: account.userId,
          slack_user_name: account.userName,
          slack_team_domain: account.teamDomain,
          expires_at: expires,
        })
        // The live-code index: a second offer for the same Slack user takes over its row.
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'slack_team_id', 'slack_user_id'])
            .where('used_at', 'is', null)
            .doUpdateSet({
              code_hash: codeHash,
              slack_user_name: account.userName,
              slack_team_domain: account.teamDomain,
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
        .selectFrom('slack_link_codes')
        .select([
          'slack_team_id',
          'slack_user_id',
          'slack_user_name',
          'slack_team_domain',
          'expires_at',
        ])
        .where('code_hash', '=', codeHash)
        .where('workspace_id', '=', ws)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            teamId: row.slack_team_id,
            userId: row.slack_user_id,
            userName: row.slack_user_name,
            teamDomain: row.slack_team_domain,
            expiresAt: row.expires_at,
          };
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
      const account = { teamId: spent.slack_team_id, userId: spent.slack_user_id };
      // Who held the link before, for the audit row. The spend above already holds the live-code
      // row, so no other redeem of this Slack account can run until this one commits.
      const before = await db
        .selectFrom('slack_user_links')
        .select('user_id')
        .where('workspace_id', '=', ws)
        .where('slack_team_id', '=', account.teamId)
        .where('slack_user_id', '=', account.userId)
        .forUpdate()
        .executeTakeFirst();
      await db
        .insertInto('slack_user_links')
        .values({
          workspace_id: ws,
          slack_team_id: account.teamId,
          slack_user_id: account.userId,
          user_id: userId,
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'slack_team_id', 'slack_user_id'])
            .doUpdateSet({ user_id: userId, linked_at: sql<Date>`now()` }),
        )
        .execute();
      const previous = before?.user_id ?? null;
      return { account, previousUserId: previous === userId ? null : previous };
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
