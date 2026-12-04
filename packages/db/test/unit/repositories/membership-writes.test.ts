import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createAccessRepository,
  createMembersRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  type Database,
  type NewSsoUser,
} from '@relay/db';

let db: Kysely<Database>;
let queries: string[];
beforeEach(() => {
  queries = [];
  const dialect = new PostgresDialect({
    pool: () => Promise.reject(new Error('the test uses a dummy driver')),
  });
  vi.spyOn(dialect, 'createDriver').mockReturnValue(new DummyDriver());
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
  expect(await createUserRepository(db).createSsoOnly(invitee)).toBe('created');
  expect(queries).toEqual([
    expect.stringContaining('insert into "users"'),
    expect.stringContaining('insert into "org_memberships"'),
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
