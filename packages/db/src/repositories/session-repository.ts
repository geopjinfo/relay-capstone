import { sql, type Kysely } from 'kysely';
import type { Database, SessionMethodColumn } from '../schema/tables.js';
import type { UserRecord } from './user-repository.js';

export type SessionMethod = SessionMethodColumn;

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly method: SessionMethod;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  readonly expiresAt: Date;
}

export interface NewSession {
  readonly id: string;
  /** SHA-256 of the cookie's token; the token itself is never stored. */
  readonly tokenSha256: Buffer;
  readonly userId: string;
  readonly method: SessionMethod;
  readonly expiresAt: Date;
  readonly userAgent: string | null;
  readonly verifiedEmail?: string;
}

export interface ActiveSession {
  readonly session: SessionRecord;
  readonly user: UserRecord;
  readonly verifiedEmail?: string;
}

export interface SessionRepository {
  create(session: NewSession): Promise<SessionRecord>;
  /**
   * The session with this token hash if it can be used now, by the database clock: before its
   * absolute end and optional current absolute limit, seen within `idleSeconds`, and its user
   * not disabled.
   */
  findActive(
    tokenSha256: Buffer,
    idleSeconds: number,
    absoluteSeconds?: number,
  ): Promise<ActiveSession | null>;
  /** Moves `last_seen_at`, at most once per `debounceSeconds`. True when it wrote. */
  touch(id: string, debounceSeconds: number): Promise<boolean>;
  /** Logout and revoke: deleting the row ends the session at once. The row's ids, or null. */
  deleteByToken(
    tokenSha256: Buffer,
  ): Promise<{ readonly sessionId: string; readonly userId: string } | null>;
}

/** Sessions belong to users, not workspaces, so there is no workspace scope here (D-288). */
export function createSessionRepository(db: Kysely<Database>): SessionRepository {
  return {
    async create(s) {
      const row = await db
        .insertInto('sessions')
        .values({
          id: s.id,
          token_sha256: s.tokenSha256,
          user_id: s.userId,
          method: s.method,
          expires_at: s.expiresAt,
          user_agent: s.userAgent,
          ...(s.verifiedEmail === undefined ? {} : { verified_email: s.verifiedEmail }),
        })
        .returning(['id', 'user_id', 'method', 'created_at', 'last_seen_at', 'expires_at'])
        .executeTakeFirstOrThrow();
      return {
        id: row.id,
        userId: row.user_id,
        method: row.method,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        expiresAt: row.expires_at,
      };
    },

    async findActive(tokenSha256, idleSeconds, absoluteSeconds) {
      let query = db
        .selectFrom('sessions as s')
        .innerJoin('users as u', 'u.id', 's.user_id')
        .select([
          's.id',
          's.user_id',
          's.method',
          's.created_at',
          's.last_seen_at',
          's.expires_at',
          's.verified_email',
          'u.email',
          'u.display_name',
          'u.disabled_at',
        ])
        .where('s.token_sha256', '=', tokenSha256)
        .where('s.expires_at', '>', sql<Date>`now()`)
        .where('s.last_seen_at', '>', sql<Date>`now() - make_interval(secs => ${idleSeconds})`)
        .where('u.disabled_at', 'is', null);
      if (absoluteSeconds !== undefined) {
        query = query.where(
          's.created_at',
          '>',
          sql<Date>`now() - make_interval(secs => ${absoluteSeconds})`,
        );
      }
      const row = await query.executeTakeFirst();
      if (row === undefined) return null;
      return {
        session: {
          id: row.id,
          userId: row.user_id,
          method: row.method,
          createdAt: row.created_at,
          lastSeenAt: row.last_seen_at,
          expiresAt: row.expires_at,
        },
        ...(row.method === 'oidc' && row.verified_email !== null
          ? { verifiedEmail: row.verified_email }
          : {}),
        user: {
          id: row.user_id,
          email: row.email,
          displayName: row.display_name,
          disabledAt: row.disabled_at,
        },
      };
    },

    async touch(id, debounceSeconds) {
      const res = await db
        .updateTable('sessions')
        .set({ last_seen_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('last_seen_at', '<', sql<Date>`now() - make_interval(secs => ${debounceSeconds})`)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async deleteByToken(tokenSha256) {
      const row = await db
        .deleteFrom('sessions')
        .where('token_sha256', '=', tokenSha256)
        .returning(['id', 'user_id'])
        .executeTakeFirst();
      return row === undefined ? null : { sessionId: row.id, userId: row.user_id };
    },
  };
}

/** Run in the settings transaction so a policy increase cannot restore an ended session. */
export async function deleteExpiredSessionsForPolicy(
  db: Kysely<Database>,
  orgId: string,
  idleSeconds: number,
  absoluteSeconds: number,
): Promise<void> {
  await db
    .deleteFrom('sessions')
    .where(
      'user_id',
      'in',
      db
        .selectFrom('workspace_memberships as membership')
        .innerJoin('workspaces as workspace', 'workspace.id', 'membership.workspace_id')
        .select('membership.user_id')
        .where('workspace.org_id', '=', orgId),
    )
    .where((eb) =>
      eb.or([
        eb(
          'last_seen_at',
          '<=',
          sql<Date>`statement_timestamp() - make_interval(secs => ${idleSeconds})`,
        ),
        eb(
          'created_at',
          '<=',
          sql<Date>`statement_timestamp() - make_interval(secs => ${absoluteSeconds})`,
        ),
      ]),
    )
    .execute();
}
