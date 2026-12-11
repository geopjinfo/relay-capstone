import { randomUUID } from 'node:crypto';
import { createLocalSecretCipher } from '@relay/clients';
import { describe, expect, it, vi } from 'vitest';
import { migratePrism } from '../../src/migrate.js';
import { createConnectionRepository } from '../../src/repositories/connection-repository.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import { createPrismDb, UNDO_0022, UNDO_0026, UNDO_0027, UNDO_0028 } from '../support/prism-db.js';

const origin = { provider: 'example', baseUrl: 'https://models.example.com/v1' };
const allowlist = [{ ...origin, prices: { chat: { inputPerMillion: 1, outputPerMillion: 2 } } }];

async function setup(pool: Parameters<typeof createConnectionRepository>[0]) {
  const complete = vi.fn().mockResolvedValue({ kind: 'ok', body: {}, usage: undefined });
  const probe = vi.fn().mockResolvedValue(true);
  const service = createProviderConnections({
    repo: createConnectionRepository(pool),
    cipher: createLocalSecretCipher(Buffer.alloc(32, 9)),
    allowlist,
    probe,
    complete,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
  const workspace = randomUUID();
  const created = await service.register(workspace, {
    ...origin,
    models: ['chat'],
    apiKey: 'first-key-0001',
  });
  const id = created?.id ?? '';
  await service.setEnabled(workspace, id, true);
  return { service, complete, probe, workspace, id };
}

describe('provider keys in Postgres (REQ-412)', () => {
  it('REQ-412: rotation keeps two active keys, refuses a third, and revoking the current key promotes the previous one', async () => {
    const db = await createPrismDb();
    try {
      const { service, complete, workspace, id } = await setup(db.pool);
      const rotated = await service.rotate(workspace, id, { apiKey: 'second-key-02' });
      if (typeof rotated === 'string') throw new Error(rotated);
      expect(rotated.keys.map((k) => [k.state, k.keyLastFour])).toEqual([
        ['current', 'y-02'],
        ['previous', '0001'],
      ]);
      expect(await service.rotate(workspace, id, { apiKey: 'third-key-003' })).toBe(
        'rotation_in_progress',
      );
      const [list] = await service.list(workspace);
      expect(list).toMatchObject({ id, keyLastFour: 'y-02' });

      const current = rotated.keys[0]?.id ?? '';
      const after = await service.revoke(workspace, id, current);
      expect(after?.keys.map((k) => k.state)).toEqual(['revoked', 'current']);
      expect(after?.keys[0]?.revokedAt).toMatch(/Z$/);
      expect((await service.list(workspace))[0]?.keyLastFour).toBe('0001');
      await (
        await service.resolve(workspace, `${id}/chat`)
      )?.call({
        target: {
          provider: id,
          model: 'chat',
          price: { inputPerMillion: 1n, outputPerMillion: 1n },
        },
        body: {},
        timeoutMs: 1_000,
      });
      expect(complete.mock.calls[0]?.[1]).toBe('first-key-0001');

      const lone = after?.keys[1]?.id ?? '';
      const none = await service.revoke(workspace, id, lone);
      expect(none?.keys.map((k) => k.state)).toEqual(['revoked', 'revoked']);
      expect(await service.resolve(workspace, `${id}/chat`)).toBeUndefined();
      expect(await service.revoke(randomUUID(), id, lone)).toBeUndefined();
      expect(await service.revoke(workspace, id, randomUUID())).toBeUndefined();

      const restored = await service.rotate(workspace, id, { apiKey: 'fourth-key-04' });
      if (typeof restored === 'string') throw new Error(restored);
      expect(restored.keys.filter((k) => k.state !== 'revoked')).toHaveLength(1);
      expect(await service.resolve(workspace, `${id}/chat`)).toBeDefined();
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('REQ-412: concurrent rotations admit exactly one, and a connection keeps at most 50 keys', async () => {
    const db = await createPrismDb();
    try {
      const { service, workspace, id } = await setup(db.wide);
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, n) =>
          service.rotate(workspace, id, { apiKey: `racing-key-${String(n)}` }),
        ),
      );
      expect(results.filter((r) => typeof r !== 'string')).toHaveLength(1);
      expect(results.filter((r) => r === 'rotation_in_progress')).toHaveLength(4);

      for (let n = 0; n < 48; n += 1) {
        const keys = await service.keys(workspace, id);
        const previous = keys?.keys.find((k) => k.state === 'previous');
        if (previous !== undefined) await service.revoke(workspace, id, previous.id);
        const out = await service.rotate(workspace, id, { apiKey: `rotated-key-${String(n)}` });
        expect(out, `rotation ${String(n)}`).not.toBe('rotation_in_progress');
      }
      const full = await service.keys(workspace, id);
      expect(full?.keys).toHaveLength(50);
      const previous = full?.keys.find((k) => k.state === 'previous');
      await service.revoke(workspace, id, previous?.id ?? '');
      expect(await service.rotate(workspace, id, { apiKey: 'one-too-many' })).toBe('key_limit');
    } finally {
      await db.drop();
    }
  }, 120_000);

  it('REQ-412: a refused call and a failed test record the error and time on the key, and a passing test clears it', async () => {
    const db = await createPrismDb();
    try {
      const { service, complete, probe, workspace, id } = await setup(db.pool);
      complete.mockResolvedValueOnce({
        kind: 'failed',
        failure: 'rejected',
        status: 401,
        message: 'no',
      });
      await (
        await service.resolve(workspace, `${id}/chat`)
      )?.call({
        target: {
          provider: id,
          model: 'chat',
          price: { inputPerMillion: 1n, outputPerMillion: 1n },
        },
        body: {},
        timeoutMs: 1_000,
      });
      let [key] = (await service.keys(workspace, id))?.keys ?? [];
      expect(key).toMatchObject({ state: 'current', lastError: 'auth_failed' });
      expect(key?.lastErrorAt).toMatch(/Z$/);
      probe.mockResolvedValueOnce(false);
      await service.test(workspace, id);
      [key] = (await service.keys(workspace, id))?.keys ?? [];
      expect(key?.lastError).toBe('probe_failed');
      await service.test(workspace, id);
      [key] = (await service.keys(workspace, id))?.keys ?? [];
      expect(key).toMatchObject({ lastError: null, lastErrorAt: null });
      expect(await service.keys(randomUUID(), id)).toBeUndefined();
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('REQ-412: the gateway role holds only the column grants key changes need', async () => {
    const db = await createPrismDb();
    try {
      const grants = await db.pool.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.column_privileges
          WHERE grantee = 'prism_gateway' AND privilege_type = 'UPDATE'
            AND table_schema = 'prism' AND table_name LIKE 'provider_%'
          ORDER BY 1, 2`,
      );
      expect(grants.rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
        'provider_connections.enabled',
        'provider_connections.key_fingerprint',
        'provider_connections.key_last_four',
        'provider_connections.secret_ref',
        'provider_credentials.last_error',
        'provider_credentials.last_error_at',
        'provider_credentials.revoked_at',
      ]);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it("REQ-412: 0017 turns each existing credential into its connection's current key", async () => {
    const db = await createPrismDb();
    try {
      await db.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0017_provider_keys';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        ALTER TABLE prism.provider_credentials
          DROP COLUMN connection_id, DROP COLUMN key_last_four, DROP COLUMN key_fingerprint,
          DROP COLUMN created_at, DROP COLUMN revoked_at, DROP COLUMN last_error,
          DROP COLUMN last_error_at;
      `);
      const [workspace, id, ref] = [randomUUID(), randomUUID(), randomUUID()];
      await db.pool.query(
        `WITH s AS (
          INSERT INTO prism.provider_credentials (workspace_id, id, kek_id, wrapped_key, ciphertext)
          VALUES ($1, $3, 'k1', '\\x00', '\\x00') RETURNING workspace_id, id)
        INSERT INTO prism.provider_connections
          (workspace_id, id, provider, base_url, models, secret_ref, key_last_four, key_fingerprint)
        SELECT workspace_id, $2, 'example', 'https://models.example.com/v1', '{chat}', id, 'abcd', $4
        FROM s`,
        [workspace, id, ref, 'f'.repeat(64)],
      );
      expect(await migratePrism({ databaseUrl: db.url })).toEqual([
        '0017_provider_keys',
        '0018_workspace_routes',
        '0019_run_keys',
        '0020_request_replayed',
        '0021_replay_route_version',
        '0022_external_keys',
        '0023_semantic_cache',
        '0024_route_requirements',
        '0025_route_cache',
        '0026_capture_per_workspace',
        '0027_partial_search_indexes',
        '0028_capture_settings_updated_at',
        '0029_workspace_retention',
      ]);
      const keys = await createConnectionRepository(db.pool).keys(workspace, id);
      expect(keys).toMatchObject([
        { id: ref, state: 'current', keyLastFour: 'abcd', revokedAt: null, lastError: null },
      ]);
    } finally {
      await db.drop();
    }
  }, 60_000);
});
