import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashKey } from '../../src/domain/keys.js';
import {
  createExternalKeyRepository,
  createKeyRepository,
} from '../../src/repositories/key-repository.js';
import type { NewExternalKey } from '../../src/services/ports.js';
import { createExternalKeys, MAX_ACTIVE_EXTERNAL_KEYS } from '../../src/services/external-keys.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
beforeAll(async () => {
  db = await createPrismDb();
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const ROUTE = `${randomUUID()}/chat`;

function newKey(workspaceId: string, over: Partial<NewExternalKey> = {}): NewExternalKey {
  const id = `ext_${randomUUID()}`;
  return {
    id,
    workspaceId,
    keyHash: hashKey(id),
    label: 'Billing app',
    routes: [ROUTE],
    rpmLimit: 30,
    monthlyBudgetMicros: 2_500_000n,
    ...over,
  };
}

describe('external keys in Postgres (REQ-423)', () => {
  it('REQ-423: a minted key authenticates as an external, workspace-scoped, one-pass key and lists without its hash', async () => {
    const service = createExternalKeys({
      repo: createExternalKeyRepository(db.wide),
      routeExists: () => Promise.resolve(true),
      newId: randomUUID,
    });
    const ws = `ws_${randomUUID()}`;
    const out = await service.mint(ws, {
      label: 'Billing app',
      routes: [ROUTE],
      rpm_limit: 30,
      monthly_budget_micros: 2_500_000n,
    });
    if (out.kind !== 'minted') throw new Error(out.kind);
    const found = await createKeyRepository(db.pool).findByHash(hashKey(out.key));
    expect(found).toEqual({
      id: out.view.id,
      workspaceId: ws,
      enabled: true,
      allowedModels: [ROUTE],
      rpmLimit: 30,
      monthlyBudgetMicros: 2_500_000n,
      policy: { origin: 'external', maxRetries: 0, semanticCache: false, stream: false },
    });
    const stored = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM prism.keys k WHERE strpos(k::text, $1) > 0`,
      [out.key],
    );
    expect(stored.rows[0]?.n).toBe('0');
    expect(await service.list(ws)).toEqual([out.view]);
    expect(await service.list(`ws_${randomUUID()}`)).toEqual([]);
  });

  it("REQ-423: the list shows this month's metered spend", async () => {
    const repo = createExternalKeyRepository(db.wide);
    const ws = `ws_${randomUUID()}`;
    const view = await repo.insert(newKey(ws), MAX_ACTIVE_EXTERNAL_KEYS);
    if (view === 'key_limit') throw new Error('limit');
    await db.pool.query(
      `INSERT INTO prism.usage (key_id, month, spent_micros)
       VALUES ($1, date_trunc('month', now() AT TIME ZONE 'UTC')::date, 1234),
              ($1, date_trunc('month', now() AT TIME ZONE 'UTC')::date - 31, 99)`,
      [view.id],
    );
    expect((await repo.list(ws))[0]?.spentMicros).toBe(1234n);
  });

  it('REQ-423: concurrent mints never pass the per-workspace active limit', async () => {
    const repo = createExternalKeyRepository(db.wide);
    const ws = `ws_${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: MAX_ACTIVE_EXTERNAL_KEYS + 5 }, () =>
        repo.insert(newKey(ws), MAX_ACTIVE_EXTERNAL_KEYS),
      ),
    );
    expect(results.filter((r) => r === 'key_limit')).toHaveLength(5);
    expect(await repo.list(ws)).toHaveLength(MAX_ACTIVE_EXTERNAL_KEYS);
  });

  it('REQ-423: revoking disables the key at once, keeps the first revoke time and frees a place', async () => {
    const repo = createExternalKeyRepository(db.wide);
    const ws = `ws_${randomUUID()}`;
    const keys = [];
    for (let i = 0; i < 2; i += 1) {
      const v = await repo.insert(newKey(ws), 2);
      if (v === 'key_limit') throw new Error('limit');
      keys.push(v);
    }
    expect(await repo.insert(newKey(ws), 2)).toBe('key_limit');
    const first = keys[0]?.id ?? '';
    const revoked = await repo.revoke(ws, first);
    expect(revoked?.revokedAt).toMatch(/Z$/);
    const again = await repo.revoke(ws, first);
    expect(again?.revokedAt).toBe(revoked?.revokedAt);
    expect((await createKeyRepository(db.pool).findByHash(hashKey(first)))?.enabled).toBe(false);
    expect(await repo.revoke(`ws_${randomUUID()}`, keys[1]?.id ?? '')).toBeUndefined();
    expect(await repo.insert(newKey(ws), 2)).not.toBe('key_limit');
  });

  it('REQ-423: the table refuses an external key with no workspace or label, or a revoked key left enabled', async () => {
    const insert = (sql: string) => db.pool.query(sql);
    await expect(
      insert(`INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros, origin, label)
              VALUES ('x1', '${'a'.repeat(64)}', '{r}', 1, 0, 'external', 'l')`),
    ).rejects.toThrow(/keys_external_shape/);
    await expect(
      insert(`INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros, origin, workspace_id)
              VALUES ('x2', '${'b'.repeat(64)}', '{r}', 1, 0, 'external', 'ws')`),
    ).rejects.toThrow(/keys_external_shape/);
    await expect(
      insert(`INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros, origin, workspace_id, label, stream)
              VALUES ('x3', '${'c'.repeat(64)}', '{r}', 1, 0, 'external', 'ws', 'l', true)`),
    ).rejects.toThrow(/keys_external_shape|keys_relay_one_pass/);
    await expect(
      insert(`INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros, revoked_at)
              VALUES ('x4', '${'d'.repeat(64)}', '{r}', 1, 0, now())`),
    ).rejects.toThrow(/keys_revoked_disabled/);
    await expect(
      insert(`INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros, origin)
              VALUES ('x5', '${'e'.repeat(64)}', '{r}', 1, 0, 'partner')`),
    ).rejects.toThrow(/keys_origin_check/);
  });
});
