import { DummyDriver, Kysely, PostgresDialect, type DatabaseConnection } from 'kysely';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import {
  createAccessRepository,
  createMembersRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  type Database,
  type NewLocalUser,
  type NewSsoUser,
} from '@relay/db';

let db: Kysely<Database>;
let executeQuery: MockInstance<DatabaseConnection['executeQuery']>;
let queries: string[];
beforeEach(async () => {
  queries = [];
  const dialect = new PostgresDialect({
    pool: () => Promise.reject(new Error('the test uses a dummy driver')),
  });
  const driver = new DummyDriver();
  const connection = await driver.acquireConnection();
  executeQuery = vi.spyOn(connection, 'executeQuery');
  vi.spyOn(driver, 'acquireConnection').mockResolvedValue(connection);
  vi.spyOn(dialect, 'createDriver').mockReturnValue(driver);
  db = new Kysely<Database>({
    dialect,
    log: (event) => {
      queries.push(event.query.sql);
    },
  });
});
afterEach(async () => db.destroy());

it('REQ-435: operator provisioning can create an SSO account without workspace access', async () => {
  const invitee: NewSsoUser = {
    id: 'usr_invited',
    email: 'invitee@example.com',
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_SCOPE.workspaceId,
    workspaceRole: null,
  };
  executeQuery.mockResolvedValueOnce({ rows: [{ id: invitee.id }] });
  expect(await createUserRepository(db).createSsoOnly(invitee)).toBe('created');
  expect(queries).toEqual([
    expect.stringContaining('insert into "users"'),
    expect.stringContaining('insert into "org_memberships"'),
  ]);
});

it('REQ-211: a duplicate email skips credentials and memberships after locking the workspace', async () => {
  const user: NewLocalUser = {
    id: 'usr_duplicate',
    email: 'OPS@example.com',
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_SCOPE.workspaceId,
    workspaceRole: 'viewer',
    passwordHash: 'unused',
    totp: { kind: 'raw', secret: Buffer.alloc(20) },
  };
  const users = createUserRepository(db);
  expect(await users.createLocal(user)).toBe('email_taken');
  expect(await users.createSsoOnly(user)).toBe('email_taken');
  expect(queries).toEqual([
    expect.stringContaining('pg_advisory_xact_lock'),
    expect.stringContaining('on conflict (lower(email)) do nothing returning "id"'),
    expect.stringContaining('pg_advisory_xact_lock'),
    expect.stringContaining('on conflict (lower(email)) do nothing returning "id"'),
  ]);
});

it('REQ-435: operator membership writes lock the workspace before touching membership rows', async () => {
  await db.transaction().execute(async (trx) => {
    const operator = createAccessRepository(trx, DEFAULT_SCOPE);
    await operator.setRole('usr_member', 'editor');
    await operator.removeMember('usr_member');
  });
  await db.transaction().execute(async (trx) => {
    const api = createMembersRepository(trx, DEFAULT_SCOPE);
    await api.lock();
    await api.changeRole('usr_member', 'viewer');
  });
  expect(queries).toEqual([
    expect.stringContaining('pg_advisory_xact_lock'),
    expect.stringContaining('insert into "workspace_memberships"'),
    expect.stringContaining('pg_advisory_xact_lock'),
    expect.stringContaining('delete from "workspace_memberships"'),
    expect.stringContaining('pg_advisory_xact_lock'),
    expect.stringContaining('update "workspace_memberships"'),
  ]);
});
