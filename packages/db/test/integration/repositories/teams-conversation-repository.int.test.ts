import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createTeamsConversationRepository,
  DEFAULT_WORKSPACE_ID,
  withWorkspace,
  type TeamsConversationRepository,
  type TeamsInstall,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const TENANT = '11111111-2222-3333-4444-555555555555';
const OTHER_TENANT = '99999999-2222-3333-4444-555555555555';
const install = (over: Partial<TeamsInstall> = {}): TeamsInstall => ({
  tenantId: TENANT,
  conversationId: '19:general@thread.tacv2',
  conversationType: 'channel',
  serviceUrl: 'https://smba.trafficmanager.net/emea/',
  name: 'Finance / General',
  ...over,
});

let db: TestDatabase;
let apiPool: pg.Pool;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

/** Runs as the api's login, in a workspace, so the row-level policies apply as in production. */
function asApi<T>(
  fn: (c: TeamsConversationRepository) => Promise<T>,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  return withWorkspace(createDb(apiPool), workspaceId, (ex) =>
    fn(createTeamsConversationRepository(ex, { workspaceId })),
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

beforeEach(async () => {
  await db.pool.query('DELETE FROM teams_conversations');
});

describe('teams conversation repository', () => {
  it('REQ-462: an install is recorded, and a repeat refreshes the service URL and name only', async () => {
    expect(await asApi((c) => c.installed(install()))).toEqual({ outcome: 'new' });
    const [first] = await asApi((c) => c.list());
    expect(first).toMatchObject({ ...install(), removedAt: null });
    expect(
      await asApi((c) =>
        c.installed(
          install({ serviceUrl: 'https://smba.trafficmanager.net/amer/', name: 'Renamed' }),
        ),
      ),
    ).toEqual({ outcome: 'repeat', previousServiceUrl: install().serviceUrl });
    const [again] = await asApi((c) => c.list());
    expect(again).toMatchObject({
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      name: 'Renamed',
      installedAt: first?.installedAt,
    });
  });

  it('REQ-462: an install naming another tenant for a known conversation changes nothing', async () => {
    await asApi((c) => c.installed(install()));
    expect(
      await asApi((c) => c.installed(install({ tenantId: OTHER_TENANT, name: 'Hijack' }))),
    ).toEqual({ outcome: 'refused' });
    expect(await asApi((c) => c.list())).toEqual([
      expect.objectContaining({ tenantId: TENANT, name: 'Finance / General' }),
    ]);
  });

  it('REQ-462: a removal keeps the row marked removed, and a re-install brings it back', async () => {
    await asApi((c) => c.installed(install()));
    await asApi((c) =>
      c.installed(
        install({ conversationId: 'a:personal', conversationType: 'personal', name: 'Ana' }),
      ),
    );
    expect(await asApi((c) => c.removed(TENANT, '19:general@thread.tacv2'))).toBe(true);
    expect(await asApi((c) => c.removed(TENANT, '19:general@thread.tacv2'))).toBe(false);
    expect(await asApi((c) => c.removed(OTHER_TENANT, 'a:personal'))).toBe(false);
    expect(await asApi((c) => c.removed(TENANT, 'never-seen'))).toBe(false);
    const listed = await asApi((c) => c.list());
    // Installed ones first.
    expect(listed.map((r) => [r.name, r.removedAt === null])).toEqual([
      ['Ana', true],
      ['Finance / General', false],
    ]);
    expect(await asApi((c) => c.installed(install()))).toEqual({ outcome: 'new' });
    expect((await asApi((c) => c.list())).every((r) => r.removedAt === null)).toBe(true);
  });

  it('REQ-462: a repeat install names the service URL it replaced, and the same one when unchanged', async () => {
    const amer = 'https://smba.trafficmanager.net/amer/';
    await asApi((c) => c.installed(install()));
    expect(await asApi((c) => c.installed(install()))).toEqual({
      outcome: 'repeat',
      previousServiceUrl: install().serviceUrl,
    });
    expect(await asApi((c) => c.installed(install({ serviceUrl: amer })))).toEqual({
      outcome: 'repeat',
      previousServiceUrl: install().serviceUrl,
    });
    expect(await asApi((c) => c.installed(install()))).toEqual({
      outcome: 'repeat',
      previousServiceUrl: amer,
    });
  });

  it('REQ-462: a conversation is found while the bot is installed in it, not after removal', async () => {
    expect(await asApi((c) => c.findInstalled('19:general@thread.tacv2'))).toBeNull();
    await asApi((c) => c.installed(install()));
    expect(await asApi((c) => c.findInstalled('19:general@thread.tacv2'))).toMatchObject({
      ...install(),
      removedAt: null,
    });
    await asApi((c) => c.removed(TENANT, '19:general@thread.tacv2'));
    expect(await asApi((c) => c.findInstalled('19:general@thread.tacv2'))).toBeNull();
  });

  it('REQ-462: each workspace sees only its own conversations', async () => {
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) SELECT 'ws_teams_other', org_id, 'Other'
         FROM workspaces WHERE id = $1 ON CONFLICT DO NOTHING`,
      [DEFAULT_WORKSPACE_ID],
    );
    await asApi((c) => c.installed(install({ name: 'Elsewhere' })), 'ws_teams_other');
    expect(await asApi((c) => c.list())).toEqual([]);
    // A repository scoped to one workspace can't write into another's session.
    await expect(
      withWorkspace(createDb(apiPool), 'ws_teams_other', (ex) =>
        createTeamsConversationRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }).installed(
          install({ conversationId: 'x' }),
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    expect((await asApi((c) => c.list(), 'ws_teams_other')).map((r) => r.name)).toEqual([
      'Elsewhere',
    ]);
  });
});
