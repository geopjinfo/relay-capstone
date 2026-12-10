import type { PoolClient } from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createSecretReader,
  createSecretRepository,
  createWorkspaceKeyRepository,
} from '@relay/db';
import { WorkspaceKeyShreddedError } from '@relay/engine';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-763 part one, migration 0151: an org's workspace data keys can be shredded, for good.

let db: TestDatabase;
const KEK = '0123456789abcdef';

async function keyed(workspaceId: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key) VALUES ($1, $2, '\\x0102'::bytea)`,
    [workspaceId, KEK],
  );
}

/** Runs `fn` as the api role, held to `workspaceId`, the way a request is. */
async function asApi<T>(workspaceId: string, fn: (c: PoolClient) => Promise<T>) {
  const c = await db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE relay_api');
    await c.query(`SELECT set_config('relay.workspace_id', $1, true)`, [workspaceId]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO organizations (id, name) VALUES ('org_sa', 'A'), ('org_sb', 'B')`,
  );
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES
       ('ws_sa1', 'org_sa', 'A1'), ('ws_sa2', 'org_sa', 'A2'), ('ws_sa3', 'org_sa', 'A3'),
       ('ws_sb1', 'org_sb', 'B1')`,
  );
  // ws_sa3 never stored a secret, so it has no key yet; the shred still marks it.
  for (const ws of ['ws_sa1', 'ws_sa2', 'ws_sb1']) await keyed(ws);
});
afterAll(async () => {
  await db.drop();
});

describe('workspace key shred (migration 0151)', () => {
  it("REQ-763: shredding an org destroys each of its workspaces' keys and no other org's, once", async () => {
    const keys = createWorkspaceKeyRepository(createDb(db.pool));
    expect(await keys.shredOrg('org_sa')).toEqual(['ws_sa1', 'ws_sa2', 'ws_sa3']);
    const rows = await db.pool.query<{ id: string; n: number; shredded: boolean }>(
      `SELECT workspace_id AS id, octet_length(wrapped_key) AS n, shredded_at IS NOT NULL AS shredded
         FROM workspace_keys ORDER BY 1`,
    );
    expect(rows.rows).toEqual([
      { id: 'ws_sa1', n: 0, shredded: true },
      { id: 'ws_sa2', n: 0, shredded: true },
      { id: 'ws_sa3', n: 0, shredded: true },
      { id: 'ws_sb1', n: 2, shredded: false },
    ]);
    expect(await keys.shredOrg('org_sa')).toEqual([]);
    // The KEK rewrap tool passes shredded keys by: there is nothing to rewrap.
    expect(await keys.countStale('fedcba9876543210')).toBe(1);
    const stale = await createDb(db.pool)
      .transaction()
      .execute((trx) => createWorkspaceKeyRepository(trx).lockStale('fedcba9876543210', '', 10));
    expect(stale.map((k) => k.workspaceId)).toEqual(['ws_sb1']);
    expect(await keys.orgExists('org_sa')).toBe(true);
    expect(await keys.orgExists('org_typo')).toBe(false);
  });

  it('REQ-763: a shredded key never opens again: the worker read and the api write both refuse it', async () => {
    const kdb = createDb(db.pool);
    await expect(createSecretReader(kdb).key('ws_sa1')).rejects.toBeInstanceOf(
      WorkspaceKeyShreddedError,
    );
    await expect(
      kdb
        .transaction()
        .execute((trx) => createSecretRepository(trx, { workspaceId: 'ws_sa1' }).lockKey()),
    ).rejects.toBeInstanceOf(WorkspaceKeyShreddedError);
    // The unlocked read behind webhook signatures and connection checks refuses it the same way.
    await expect(
      createSecretRepository(kdb, { workspaceId: 'ws_sa2' }).readKey(),
    ).rejects.toBeInstanceOf(WorkspaceKeyShreddedError);
    // A workspace that had no key at the shred can't mint one on its first write.
    await expect(
      kdb.transaction().execute((trx) =>
        createSecretRepository(trx, { workspaceId: 'ws_sa3' }).createKey({
          kekId: KEK,
          wrappedKey: Buffer.from([9]),
        }),
      ),
    ).rejects.toBeInstanceOf(WorkspaceKeyShreddedError);
    expect(await createSecretReader(kdb).key('ws_sb1')).toMatchObject({ kekId: KEK });
  });

  it("REQ-763: the api can't shred a key, and its rewrap can't give a shredded workspace a new one", async () => {
    // No grant on shredded_at.
    await expect(
      asApi('ws_sb1', (c) =>
        c.query(
          `UPDATE workspace_keys SET wrapped_key = ''::bytea, shredded_at = now() WHERE workspace_id = 'ws_sb1'`,
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // An empty wrap without a shred time breaks the live-or-shredded check.
    await expect(
      asApi('ws_sb1', (c) =>
        c.query(`UPDATE workspace_keys SET wrapped_key = ''::bytea WHERE workspace_id = 'ws_sb1'`),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // A rewrap of a shredded row (what a write after a KEK rotation does) is refused.
    await expect(
      asApi('ws_sa1', (c) =>
        c.query(
          `UPDATE workspace_keys SET wrapped_key = '\\x0304'::bytea, rewrapped_at = now() WHERE workspace_id = 'ws_sa1'`,
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // Nor can a first write insert a fresh key beside it.
    const inserted = await asApi('ws_sa1', (c) =>
      c.query(
        `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key) VALUES ('ws_sa1', $1, '\\x05'::bytea)
         ON CONFLICT (workspace_id) DO NOTHING`,
        [KEK],
      ),
    );
    expect(inserted.rowCount).toBe(0);
    const left = await sql<{ n: number }>`
      SELECT octet_length(wrapped_key) AS n FROM workspace_keys WHERE workspace_id = 'ws_sa1'`.execute(
      createDb(db.pool),
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });
});
