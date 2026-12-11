import { randomBytes } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '@relay/engine';
import {
  createDb,
  deleteExpiredSessionsForPolicy,
  type Database,
  type SessionPolicyScope,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// The api sweeps through a relay_api login, whose row policies show one workspace (REQ-436, #373).
let db: TestDatabase;
let apiPool: pg.Pool;
let api: Kysely<Database>;
let owner: Kysely<Database>;

const A1 = 'usr_sp_a1';
const A2 = 'usr_sp_a2';
const B1 = 'usr_sp_b1';
const BOTH = 'usr_sp_both';
const USERS = [A1, A2, B1, BOTH];

beforeAll(async () => {
  db = await createTestDatabase();
  for (const user of USERS) {
    await db.pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      user,
      `${user}@example.com`,
    ]);
  }
  await db.pool.query(`
    INSERT INTO organizations (id, name, slug, personal) VALUES
      ('org_sp_a', 'A', 'sp-a', false), ('org_sp_b', 'B', 'sp-b', false);
    INSERT INTO workspaces (id, org_id, name, slug) VALUES
      ('ws_sp_a1', 'org_sp_a', 'A1', 'sp-a1'), ('ws_sp_a2', 'org_sp_a', 'A2', 'sp-a2'),
      ('ws_sp_b1', 'org_sp_b', 'B1', 'sp-b1');
  `);
  // A1 is in workspace A1, A2 only in its sibling A2, B1 only in org B, BOTH in A2 and B1.
  for (const [workspace, user] of [
    ['ws_sp_a1', A1],
    ['ws_sp_a2', A2],
    ['ws_sp_b1', B1],
    ['ws_sp_b1', BOTH],
    ['ws_sp_a2', BOTH],
  ]) {
    await db.pool.query(
      "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')",
      [workspace, user],
    );
  }
  const login = `relay_sp_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  api = createDb(apiPool);
  owner = createDb(db.pool);
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

// Every user gets one session two hours old, so a one hour absolute limit ends it.
beforeEach(async () => {
  await db.pool.query('DELETE FROM sessions');
  for (const user of USERS) {
    await db.pool.query(
      `INSERT INTO sessions (id, token_sha256, user_id, method, created_at, last_seen_at, expires_at)
       VALUES ($1, $2, $3, 'local', now() - interval '2 hours', now(), now() + interval '10 hours')`,
      [`ses_${user}`, randomBytes(32), user],
    );
  }
});

async function remaining(): Promise<string[]> {
  const res = await db.pool.query<{ user_id: string }>(
    'SELECT user_id FROM sessions ORDER BY user_id',
  );
  return res.rows.map((r) => r.user_id);
}

function inWorkspace(
  conn: Kysely<Database>,
  workspaceId: string,
  fn: (trx: Kysely<Database>) => Promise<void>,
): Promise<void> {
  return conn.transaction().execute(async (trx) => {
    await sql`SELECT set_config('relay.workspace_id', ${workspaceId}, true)`.execute(trx);
    await fn(trx);
  });
}

const HOUR = 3_600;
const MAX_IDLE = 1_440 * 60;

describe('session policy sweep bounds (REQ-436, #373, #376)', () => {
  it('REQ-436: an org-level tightening ends a sibling-workspace member’s long session', async () => {
    await inWorkspace(api, 'ws_sp_a1', (trx) =>
      deleteExpiredSessionsForPolicy(trx, { level: 'org', orgId: 'org_sp_a' }, MAX_IDLE, HOUR),
    );
    // A2 is only in the sibling workspace; BOTH is in A2 and org B, and the strictest wins (D-695).
    expect(await remaining()).toEqual([B1]);
  });

  it('REQ-436: a workspace-level tightening leaves other workspaces’ members alone', async () => {
    // The owner login bypasses row security, so with it the SQL bound alone keeps A2 and BOTH.
    for (const conn of [api, owner]) {
      await inWorkspace(conn, 'ws_sp_a1', (trx) =>
        deleteExpiredSessionsForPolicy(
          trx,
          { level: 'workspace', workspaceId: 'ws_sp_a1' },
          MAX_IDLE,
          HOUR,
        ),
      );
      expect(await remaining()).toEqual([A2, B1, BOTH].sort());
    }
  });

  it('REQ-436: the org sweep refuses an org other than the transaction workspace’s', async () => {
    await expect(
      inWorkspace(api, 'ws_sp_a1', (trx) =>
        deleteExpiredSessionsForPolicy(trx, { level: 'org', orgId: 'org_sp_b' }, MAX_IDLE, HOUR),
      ),
    ).rejects.toThrow(/workspace/);
    await expect(
      api
        .transaction()
        .execute((trx) =>
          deleteExpiredSessionsForPolicy(trx, { level: 'org', orgId: 'org_sp_a' }, MAX_IDLE, HOUR),
        ),
    ).rejects.toThrow(/workspace/);
    expect(await remaining()).toEqual([...USERS].sort());
  });

  it('REQ-436: the org sweep keeps sessions inside both limits and ends idle ones', async () => {
    await db.pool.query(
      `UPDATE sessions SET last_seen_at = now() - interval '20 minutes' WHERE user_id = $1`,
      [A2],
    );
    await inWorkspace(api, 'ws_sp_a1', (trx) =>
      deleteExpiredSessionsForPolicy(trx, { level: 'org', orgId: 'org_sp_a' }, 15 * 60, 3 * HOUR),
    );
    expect(await remaining()).toEqual([A1, B1, BOTH].sort());
  });

  it('REQ-436: a role outside relay_api may not execute the org sweep function', async () => {
    const login = `relay_sp_out_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'`);
    // Schema usage, so the refusal can only come from the function's own grant.
    const grant = await db.pool.query<{ stmt: string }>(
      'SELECT format($$GRANT USAGE ON SCHEMA %I TO %I$$, current_schema(), $1::text) AS stmt',
      [login],
    );
    await db.pool.query(grant.rows[0]?.stmt ?? '');
    const url = new URL(db.url);
    url.username = login;
    url.password = password;
    const outsider = new pg.Client({ connectionString: url.toString() });
    await outsider.connect();
    try {
      await outsider.query('BEGIN');
      await outsider.query(`SELECT set_config('relay.workspace_id', 'ws_sp_a1', true)`);
      await expect(
        outsider.query('SELECT relay_expire_org_sessions($1, $2, $3)', [
          'org_sp_a',
          MAX_IDLE,
          HOUR,
        ]),
      ).rejects.toThrow(/permission denied for function relay_expire_org_sessions/);
    } finally {
      await outsider.end();
      await db.pool.query(`DROP OWNED BY ${login}`);
      await db.pool.query(`DROP ROLE ${login}`);
    }
    expect(await remaining()).toEqual([...USERS].sort());
  });

  it('REQ-436: the org sweep function refuses a zero or negative limit with SQLSTATE 22023', async () => {
    for (const [idle, absolute] of [
      [0, HOUR],
      [MAX_IDLE, 0],
      [-1, HOUR],
      [MAX_IDLE, -HOUR],
    ]) {
      const client = await apiPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('relay.workspace_id', 'ws_sp_a1', true)`);
        await expect(
          client.query('SELECT relay_expire_org_sessions($1, $2, $3)', [
            'org_sp_a',
            idle,
            absolute,
          ]),
          `idle ${String(idle)}, absolute ${String(absolute)}`,
        ).rejects.toMatchObject({ code: '22023' });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    expect(await remaining()).toEqual([...USERS].sort());
  });

  it('REQ-436: the sweep refuses a limit that is not a positive integer, in every scope', async () => {
    const scopes: SessionPolicyScope[] = [
      { level: 'workspace', workspaceId: 'ws_sp_a1' },
      { level: 'org', orgId: 'org_sp_a' },
      { level: 'install' },
    ];
    const bad = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const scope of scopes) {
      for (const value of bad) {
        const pairs: [number, number][] = [
          [value, HOUR],
          [MAX_IDLE, value],
        ];
        for (const [idle, absolute] of pairs) {
          const sweep = inWorkspace(api, 'ws_sp_a1', (trx) =>
            deleteExpiredSessionsForPolicy(trx, scope, idle, absolute),
          );
          await expect(sweep, `${scope.level} ${String(idle)}/${String(absolute)}`).rejects.toThrow(
            DomainError,
          );
          await expect(sweep).rejects.toMatchObject({ code: 'invalid_argument' });
        }
      }
    }
    expect(await remaining()).toEqual([...USERS].sort());
  });

  it('REQ-436: an install-wide sweep at startup ends every session past the limits', async () => {
    await db.pool.query('UPDATE sessions SET created_at = now() WHERE user_id = $1', [B1]);
    await deleteExpiredSessionsForPolicy(api, { level: 'install' }, MAX_IDLE, HOUR);
    expect(await remaining()).toEqual([B1]);
  });
});
