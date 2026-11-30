import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  createDb,
  createSecretRepository,
  createUnitOfWork,
  createWorkspaceKeyRepository,
  type SecretRepository,
  type UnitOfWork,
  type WorkspaceKeyRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let home: UnitOfWork<{ secrets: SecretRepository }>;
let other: UnitOfWork<{ secrets: SecretRepository }>;
let admin: UnitOfWork<{ keys: WorkspaceKeyRepository }>;

const KEY = { kekId: 'aaaaaaaaaaaaaaaa', wrappedKey: Buffer.from('wrapped-home') };

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
  const k = createDb(db.pool);
  home = createUnitOfWork(k, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: 'ws_default' }),
  }));
  other = createUnitOfWork(k, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: 'ws_other' }),
  }));
  admin = createUnitOfWork(k, (ex) => ({ keys: createWorkspaceKeyRepository(ex) }));
});
afterAll(async () => {
  await db.drop();
});

describe('secret repository', () => {
  it('REQ-223: the first createKey wins and a second returns the stored key, not its own', async () => {
    const first = await home.transaction(async ({ secrets }) => ({
      ok: true,
      key: await secrets.createKey(KEY),
    }));
    expect(first.key.wrappedKey.equals(KEY.wrappedKey)).toBe(true);
    const second = await home.transaction(async ({ secrets }) => ({
      ok: true,
      key: await secrets.createKey({ kekId: 'bbbbbbbbbbbbbbbb', wrappedKey: Buffer.from('late') }),
    }));
    expect(second.key).toEqual(KEY);
  });

  it('REQ-223: versions count up per name; list and versions stay in the workspace', async () => {
    await other.transaction(async ({ secrets }) => {
      await secrets.createKey({ kekId: 'cccccccccccccccc', wrappedKey: Buffer.from('w-other') });
      await secrets.addVersion('SHARED', await secrets.nextVersion('SHARED'), Buffer.from([1]));
      return { ok: true };
    });
    for (let i = 0; i < 3; i += 1)
      await home.transaction(async ({ secrets }) => {
        await secrets.lockKey();
        await secrets.addVersion('SHARED', await secrets.nextVersion('SHARED'), Buffer.from([i]));
        return { ok: true };
      });
    const view = await home.transaction(async ({ secrets }) => ({
      ok: true,
      list: await secrets.list(),
      versions: await secrets.versions('SHARED'),
    }));
    expect(view.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(view.list).toEqual([
      expect.objectContaining({ name: 'SHARED', currentVersion: 3, versions: 3 }),
    ]);
  });

  it('REQ-223: revoke is once; current_version skips revoked versions', async () => {
    const r = await home.transaction(async ({ secrets }) => ({
      ok: true,
      first: await secrets.revoke('SHARED', 3),
      again: await secrets.revoke('SHARED', 3),
      missing: await secrets.revoke('SHARED', 9),
      otherWs: await secrets.revoke('NOPE', 1),
      list: await secrets.list(),
    }));
    expect([r.first, r.again, r.missing, r.otherWs]).toEqual([
      'revoked',
      'already_revoked',
      'not_found',
      'not_found',
    ]);
    expect(r.list[0]?.currentVersion).toBe(2);
    const otherStill = await other.transaction(async ({ secrets }) => ({
      ok: true,
      v: await secrets.versions('SHARED'),
    }));
    expect(otherStill.v.map((v) => v.status)).toEqual(['active']);
  });

  it('REQ-223: the database refuses a bad name, version 0 and a revoked row without revoked_at', async () => {
    for (const [sqlText, params] of [
      [
        `INSERT INTO secrets (workspace_id, name, version, ciphertext) VALUES ('ws_default', '1x', 1, '\\x00')`,
        [],
      ],
      [
        `INSERT INTO secrets (workspace_id, name, version, ciphertext) VALUES ('ws_default', 'OK', 0, '\\x00')`,
        [],
      ],
      [
        `INSERT INTO secrets (workspace_id, name, version, ciphertext, status) VALUES ('ws_default', 'OK', 1, '\\x00', 'revoked')`,
        [],
      ],
      [
        `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key) VALUES ('ws_none', 'zz', '\\x00')`,
        [],
      ],
    ] as const) {
      const err: unknown = await db.pool.query(sqlText, [...params]).then(
        () => null,
        (e: unknown) => e,
      );
      // 23xxx: an integrity constraint (check, foreign key) refused the row.
      const code = err instanceof Error && 'code' in err ? String(err.code) : 'none';
      expect(code.startsWith('23'), `${sqlText}: ${code}`).toBe(true);
    }
  });
});

describe('workspace key repository (rewrap)', () => {
  it('REQ-223: lockStale pages past keys already under the KEK, and rewrap only replaces the wrap it read', async () => {
    const page = await admin.transaction(async ({ keys }) => ({
      ok: true,
      stale: await keys.lockStale('aaaaaaaaaaaaaaaa', '', 10),
    }));
    expect(page.stale.map((k) => k.workspaceId)).toEqual(['ws_other']);
    const after = await admin.transaction(async ({ keys }) => ({
      ok: true,
      none: await keys.lockStale('aaaaaaaaaaaaaaaa', 'ws_other', 10),
    }));
    expect(after.none).toEqual([]);
    const stale = page.stale[0];
    if (stale === undefined) throw new Error('no stale key');
    const next = { kekId: 'aaaaaaaaaaaaaaaa', wrappedKey: Buffer.from('rewrapped') };
    const res = await admin.transaction(async ({ keys }) => ({
      ok: true,
      first: await keys.rewrap(stale, next),
      // The row no longer has the old KEK id, so a stale second writer changes nothing.
      second: await keys.rewrap(stale, { ...next, wrappedKey: Buffer.from('lost') }),
    }));
    expect([res.first, res.second]).toEqual([true, false]);
    const row = await db.pool.query<{ wrapped_key: Buffer; rewrapped: boolean }>(
      `SELECT wrapped_key, rewrapped_at IS NOT NULL AS rewrapped FROM workspace_keys WHERE workspace_id = 'ws_other'`,
    );
    expect(row.rows[0]?.wrapped_key.toString()).toBe('rewrapped');
    expect(row.rows[0]?.rewrapped).toBe(true);
  });

  it('REQ-223: countStale counts without locks, and only a role that sees every workspace passes the rewrap check', async () => {
    const counts = await admin.transaction(async ({ keys }) => ({
      ok: true,
      under: await keys.countStale('aaaaaaaaaaaaaaaa'),
      other: await keys.countStale('bbbbbbbbbbbbbbbb'),
      owner: await keys.seesEveryWorkspace(),
    }));
    expect(counts).toMatchObject({ under: 0, other: 2, owner: true });
    // The api's role sees no key outside a request, so a rewrap as it would find nothing.
    const asApi = await createDb(db.pool)
      .transaction()
      .execute(async (tx) => {
        await sql`SET LOCAL ROLE relay_api`.execute(tx);
        return createWorkspaceKeyRepository(tx).seesEveryWorkspace();
      });
    expect(asApi).toBe(false);
  });
});
