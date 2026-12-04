import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceRoleColumn } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

type Role = WorkspaceRoleColumn;
type Member = { user_id: string; email: string; role: Role };
type Invite = { id: string; email: string; role: Role; expires_at: Date };
type NewInvite = Omit<Invite, 'expires_at'> & { token_sha256: Buffer };

export interface MembersRepository {
  lock(): Promise<void>;
  list(): Promise<Member[]>;
  member(userId: string): Promise<Member | undefined>;
  memberByEmail(email: string): Promise<Member | undefined>;
  ownerCount(): Promise<number>;
  changeRole(userId: string, role: Role): Promise<void>;
  add(userId: string, role: Role): Promise<boolean>;
  inviteForEmail(email: string): Promise<(Invite & { active: boolean }) | undefined>;
  activeInvite(hash: Buffer): Promise<Invite | undefined>;
  issue(fields: NewInvite): Promise<Invite>;
  consume(email: string): Promise<void>;
}

export function createMembersRepository(
  db: Kysely<Database>,
  { workspaceId }: WorkspaceScope,
): MembersRepository {
  const roster = () =>
    db
      .selectFrom('workspace_memberships as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['m.user_id', 'u.email', 'm.role'])
      .where('m.workspace_id', '=', workspaceId);
  const invites = () => db.selectFrom('workspace_invites').where('workspace_id', '=', workspaceId);
  const columns = ['id', 'email', 'role', 'expires_at'] as const;

  return {
    async lock() {
      // Also used by the last-owner trigger in 0043.
      await sql`select pg_advisory_xact_lock(hashtextextended('relay.members:' || ${workspaceId}, 0))`.execute(
        db,
      );
    },
    list: () => roster().orderBy('u.email').orderBy('m.user_id').execute(),
    member: (userId: string) => roster().where('m.user_id', '=', userId).executeTakeFirst(),
    memberByEmail: (email: string) =>
      roster()
        .where(sql<string>`lower(u.email)`, '=', email)
        .executeTakeFirst(),
    async ownerCount() {
      const count = await db
        .selectFrom('workspace_memberships')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('workspace_id', '=', workspaceId)
        .where('role', '=', 'owner')
        .executeTakeFirstOrThrow();
      return Number(count.count);
    },
    async changeRole(userId: string, role: Role) {
      await db
        .updateTable('workspace_memberships')
        .set({ role, updated_at: sql`statement_timestamp()` })
        .where('workspace_id', '=', workspaceId)
        .where('user_id', '=', userId)
        .execute();
    },
    async add(userId: string, role: Role) {
      const inserted = await db
        .insertInto('workspace_memberships')
        .values({ workspace_id: workspaceId, user_id: userId, role })
        .onConflict((conflict) => conflict.columns(['workspace_id', 'user_id']).doNothing())
        .returning('user_id')
        .executeTakeFirst();
      return inserted !== undefined;
    },
    inviteForEmail: (email: string) =>
      invites()
        .select(columns)
        .select(sql<boolean>`expires_at > statement_timestamp()`.as('active'))
        .where('email', '=', email)
        .executeTakeFirst(),
    activeInvite: (hash: Buffer) =>
      invites()
        .select(columns)
        .where('token_sha256', '=', hash)
        .where('expires_at', '>', sql<Date>`statement_timestamp()`)
        .executeTakeFirst(),
    async issue(fields) {
      const expires_at = sql<Date>`statement_timestamp() + interval '24 hours'`;
      return db
        .insertInto('workspace_invites')
        .values({ ...fields, workspace_id: workspaceId, expires_at })
        .onConflict((conflict) =>
          conflict.columns(['workspace_id', 'email']).doUpdateSet({
            id: fields.id,
            role: fields.role,
            token_sha256: fields.token_sha256,
            expires_at,
          }),
        )
        .returning(columns)
        .executeTakeFirstOrThrow();
    },
    async consume(email: string) {
      await db
        .deleteFrom('workspace_invites')
        .where('workspace_id', '=', workspaceId)
        .where('email', '=', email)
        .execute();
    },
  };
}
