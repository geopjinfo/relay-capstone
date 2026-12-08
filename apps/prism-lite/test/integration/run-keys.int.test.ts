import { describe, expect, it } from 'vitest';
import { hashKey } from '../../src/domain/keys.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { createRunKeyRepository } from '../../src/repositories/run-key-repository.js';
import { runKeyId } from '../../src/services/route-test.js';
import { createPrismDb } from '../support/prism-db.js';

const limits = { rpmLimit: 600, monthlyBudgetMicros: 100_000_000 };

describe('run keys in Postgres (REQ-416)', () => {
  it('REQ-416: set_run_key adds one route-only, one-pass key per workspace, and a new hash retires the old one', async () => {
    const db = await createPrismDb();
    try {
      const runKeys = createRunKeyRepository(db.pool);
      const keys = createKeyRepository(db.pool);
      const first = hashKey('prk_first');
      expect(await runKeys.set('ws_a', first, limits)).toBe('run:ws_a');
      expect(await keys.findByHash(first)).toMatchObject({
        id: 'run:ws_a',
        workspaceId: 'ws_a',
        enabled: true,
        allowedModels: ['@routes'],
        rpmLimit: 600,
        monthlyBudgetMicros: 100_000_000n,
        policy: { origin: 'relay', maxRetries: 0, semanticCache: false, stream: false },
      });
      const second = hashKey('prk_second');
      expect(await runKeys.set('ws_a', second, { ...limits, rpmLimit: 30 })).toBe('run:ws_a');
      expect(await keys.findByHash(first)).toBeUndefined();
      expect(await keys.findByHash(second)).toMatchObject({ id: 'run:ws_a', rpmLimit: 30 });
      expect(await runKeys.set('ws_b', hashKey('prk_b'), limits)).toBe('run:ws_b');
      const rows = await db.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM prism.keys WHERE id LIKE 'run:%'`,
      );
      expect(rows.rows[0]?.n).toBe('2');
    } finally {
      await db.drop();
    }
  });

  it('REQ-416: set_run_key refuses bad arguments and never takes over an operator key with the same id', async () => {
    const db = await createPrismDb();
    try {
      const runKeys = createRunKeyRepository(db.pool);
      const hash = hashKey('prk_x');
      for (const [ws, h, l] of [
        ['bad ws', hash, limits],
        ['ws_a', 'not-a-hash', limits],
        ['ws_a', hash, { ...limits, rpmLimit: 0 }],
        ['ws_a', hash, { ...limits, monthlyBudgetMicros: -1 }],
      ] as const) {
        await expect(runKeys.set(ws, h, l)).rejects.toThrow(/invalid/);
      }
      await createKeyRepository(db.pool).upsert({
        id: 'run:ws_op',
        keyHash: hashKey('operator'),
        allowedModels: ['fast'],
        rpmLimit: 10,
        monthlyBudgetMicros: 1n,
      });
      await expect(runKeys.set('ws_op', hash, limits)).rejects.toThrow(/taken/);
      const kept = await db.pool.query<{ allowed_models: string[] }>(
        `SELECT allowed_models FROM prism.keys WHERE id = 'run:ws_op'`,
      );
      expect(kept.rows[0]?.allowed_models).toEqual(['fast']);

      // A route-only key under the id but bound to another workspace is not taken over either.
      await createKeyRepository(db.pool).upsert({
        id: 'run:ws_b',
        keyHash: hashKey('elsewhere'),
        allowedModels: ['@routes'],
        rpmLimit: 10,
        monthlyBudgetMicros: 1n,
        workspaceId: 'ws_other',
      });
      await expect(runKeys.set('ws_b', hash, limits)).rejects.toThrow(/taken/);
      const other = await db.pool.query<{ workspace_id: string; key_hash: string }>(
        `SELECT workspace_id, key_hash FROM prism.keys WHERE id = 'run:ws_b'`,
      );
      expect(other.rows[0]).toEqual({ workspace_id: 'ws_other', key_hash: hashKey('elsewhere') });
    } finally {
      await db.drop();
    }
  });

  it("REQ-426: the route test finds a workspace's run key by the id set_run_key gives it", async () => {
    const db = await createPrismDb();
    try {
      const keys = createKeyRepository(db.pool);
      expect(await keys.findById(runKeyId('ws_t'))).toBeUndefined();
      const id = await createRunKeyRepository(db.pool).set('ws_t', hashKey('prk_t'), limits);
      expect(id).toBe(runKeyId('ws_t'));
      expect(await keys.findById(id)).toMatchObject({
        id,
        workspaceId: 'ws_t',
        enabled: true,
        allowedModels: ['@routes'],
      });
    } finally {
      await db.drop();
    }
  });
});
