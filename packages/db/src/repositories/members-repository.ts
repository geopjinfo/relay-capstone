import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceRoleColumn } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';
import { lockWorkspaceMembers } from './workspace-membership-lock.js';

type Role = WorkspaceRoleColumn;
type Member = { user_id: string; email: string; role: Role };
type Invite = { id: string; email: string; role: Role; expires_at: Date };
type NewInvite = Omit<Invite, 'expires_at'> & { token_sha256: Buffer };
/** A member as an approval preview needs them (REQ-439). */
export type MemberStatus = { user_id: string; email: string; role: Role; disabled: boolean };

export interface MembersRepository {
  lock(): Promise<void>;
  list(): Promise<Member[]>;
  member(userId: string): Promise<Member | undefined>;
  memberByEmail(email: string): Promise<Member | undefined>;
  /**
   * The members among `userIds` with whether their account is disabled, ordered by email. At
   * most `limit` rows.
   */
  statuses(userIds: readonly string[], limit: number): Promise<MemberStatus[]>;
  /**
   * Active members who might decide approvals on `workflowId`: an approver role or above, or a
   * grant on that workflow. Project caps can still lower some of them. Ordered by email, at most
   * `limit` rows.
   */
  mightDecide(workflowId: string, limit: number): Promise<MemberStatus[]>;
  /**
   * Owners whose account is enabled, plus `changing` when it is a disabled owner, so 1 or less
   * means no enabled owner other than `changing` (REQ-435). A disabled owner can't act.
   */
  ownerCount(changing: string): Promise<number>;
  /**
   * Active members in `roles` with no local credentials, so no TOTP from Relay: they sign in
   * only through an identity provider (REQ-600).
   */
  withoutTotp(roles: readonly Role[]): Promise<Member[]>;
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
  const statusRows = () =>
    db
      .selectFrom('workspace_memberships as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select([
        'm.user_id',
        'u.email',
        'm.role',
        sql<boolean>`u.disabled_at IS NOT NULL`.as('disabled'),
      ])
      .where('m.workspace_id', '=', workspaceId);
  const invites = () => db.selectFrom('workspace_invites').where('workspace_id', '=', workspaceId);
  const columns = ['id', 'email', 'role', 'expires_at'] as const;

  return {
    lock: () => lockWorkspaceMembers(db, workspaceId),
    list: () => roster().orderBy('u.email').orderBy('m.user_id').execute(),
    member: (userId: string) => roster().where('m.user_id', '=', userId).executeTakeFirst(),
    memberByEmail: (email: string) =>
      roster()
        .where(sql<string>`lower(u.email)`, '=', email)
        .executeTakeFirst(),
    withoutTotp: (roles: readonly Role[]) =>
      roles.length === 0
        ? Promise.resolve([])
        : roster()
            .where('m.role', 'in', roles)
            .where('u.disabled_at', 'is', null)
            // IdP-only users have no credentials row; since 0145 a multi-mode local account may
            // also hold no secret (D-2130). Either way there is no Relay TOTP.
            .where(
              sql<boolean>`NOT EXISTS (SELECT 1 FROM user_credentials c WHERE c.user_id = m.user_id
                AND (c.totp_secret IS NOT NULL OR c.totp_sealed IS NOT NULL))`,
            )
            .orderBy('u.email')
            .orderBy('m.user_id')
            .execute(),
    async statuses(userIds, limit) {
      if (userIds.length === 0) return [];
      return statusRows()
        .where('m.user_id', 'in', [...userIds])
        .orderBy('u.email')
        .orderBy('m.user_id')
        .limit(limit)
        .execute();
    },
    mightDecide: (workflowId, limit) =>
      statusRows()
        .where('u.disabled_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('m.role', 'in', ['approver', 'editor', 'admin', 'owner']),
            eb.exists(
              eb
                .selectFrom('workflow_grants as g')
                .select('g.user_id')
                .whereRef('g.user_id', '=', 'm.user_id')
                .where('g.workspace_id', '=', workspaceId)
                .where('g.workflow_id', '=', workflowId),
            ),
          ]),
        )
        .orderBy('u.email')
        .orderBy('m.user_id')
        .limit(limit)
        .execute(),
    async ownerCount(changing) {
      const count = await db
        .selectFrom('workspace_memberships as m')
        .innerJoin('users as u', 'u.id', 'm.user_id')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('m.workspace_id', '=', workspaceId)
        .where('m.role', '=', 'owner')
        .where((eb) => eb.or([eb('u.disabled_at', 'is', null), eb('m.user_id', '=', changing)]))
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
