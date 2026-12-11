import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { createExternalKeyController } from '../../src/controllers/external-key-controller.js';
import { hashKey } from '../../src/domain/keys.js';
import {
  createExternalKeyRepository,
  createKeyRepository,
} from '../../src/repositories/key-repository.js';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import type { NewExternalKey } from '../../src/domain/ports.js';
import { createExternalKeys, MAX_ACTIVE_EXTERNAL_KEYS } from '../../src/services/external-keys.js';
import { ok } from '../support/fakes.js';
import { migratePrism } from '../../src/migrate.js';
import {
  awayFromMinuteEdge,
  createPrismDb,
  type PrismDb,
  UNDO_0022,
  UNDO_0023,
  UNDO_0024,
  UNDO_0025,
  UNDO_0026,
  UNDO_0027,
  UNDO_0028,
} from '../support/prism-db.js';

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
    const view = await repo.insert(newKey(ws));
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
      Array.from({ length: MAX_ACTIVE_EXTERNAL_KEYS + 5 }, () => repo.insert(newKey(ws))),
    );
    expect(results.filter((r) => r === 'key_limit')).toHaveLength(5);
    expect(await repo.list(ws)).toHaveLength(MAX_ACTIVE_EXTERNAL_KEYS);
  });

  it('REQ-423: revoking disables the key at once, keeps the first revoke time and frees a place', async () => {
    const repo = createExternalKeyRepository(db.wide);
    const ws = `ws_${randomUUID()}`;
    const keys = [];
    for (let i = 0; i < MAX_ACTIVE_EXTERNAL_KEYS; i += 1) {
      const v = await repo.insert(newKey(ws));
      if (v === 'key_limit') throw new Error('limit');
      keys.push(v);
    }
    expect(await repo.insert(newKey(ws))).toBe('key_limit');
    const first = keys[0]?.id ?? '';
    const revoked = await repo.revoke(ws, first);
    expect(revoked?.revokedAt).toMatch(/Z$/);
    const again = await repo.revoke(ws, first);
    expect(again?.revokedAt).toBe(revoked?.revokedAt);
    expect((await createKeyRepository(db.pool).findByHash(hashKey(first)))?.enabled).toBe(false);
    expect(await repo.revoke(`ws_${randomUUID()}`, keys[1]?.id ?? '')).toBeUndefined();
    expect(await repo.insert(newKey(ws))).not.toBe('key_limit');
    // Active keys first, then newest first, so a revoked key never hides a live one.
    const listed = await repo.list(ws);
    expect(listed.at(-1)?.id).toBe(first);
    expect(listed.slice(0, -1).every((k) => k.revokedAt === null)).toBe(true);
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

describe('external keys through the real meter and request log (REQ-423)', () => {
  const TOKEN = randomUUID();
  const lines: string[] = [];
  let app: PrismFastify;
  let calls = 0;

  beforeAll(() => {
    const connections = {
      resolve: (_ws: string, alias: string) =>
        Promise.resolve(
          alias === ROUTE
            ? {
                target: {
                  provider: 'conn',
                  model: 'chat',
                  price: { inputPerMillion: 1_000_000n, outputPerMillion: 1_000_000n },
                },
                dataControls: { region: null, zeroRetention: false, dataCollection: null },
                structuredOutput: false,
                call: () => {
                  calls += 1;
                  return Promise.resolve(ok());
                },
              }
            : undefined,
        ),
    };
    const gateway = createGatewayService(
      { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 64, holdGraceMs: 30_000 },
      {
        keys: createKeyRepository(db.wide),
        meter: createMeterRepository(db.wide),
        upstream: { call: () => Promise.reject(new Error('no pack upstream here')) },
        connections,
        externalKeys: true,
        requests: createRequestRepository(db.wide),
        log: {
          warn: (fields, msg) => lines.push(JSON.stringify({ fields, msg })),
          info: (fields) => lines.push(JSON.stringify(fields)),
        },
        newId: randomUUID,
        now: () => performance.now(),
      },
    );
    const sink = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const keys = createExternalKeys({
      repo: createExternalKeyRepository(db.wide),
      routeExists: async (ws, route) => (await connections.resolve(ws, route)) !== undefined,
      newId: randomUUID,
    });
    app = buildApp({
      logger: pino({ level: 'trace' }, sink),
      chat: createChatController(gateway),
      externalKeys: { adminToken: TOKEN, controller: createExternalKeyController(keys) },
    });
  });
  afterAll(async () => {
    await app.close();
  });

  async function mint(over: Record<string, unknown> = {}): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/ws_${randomUUID()}/gateway-keys`,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: {
        label: 'Billing app',
        routes: [ROUTE],
        rpm_limit: 30,
        monthly_budget_micros: '2500000',
        ...over,
      },
    });
    expect(res.statusCode).toBe(201);
    const key: unknown = res.json<Record<string, unknown>>()['key'];
    if (typeof key !== 'string') throw new Error('no key in the mint answer');
    return key;
  }

  const chat = (key: string, over: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${key}` },
      payload: {
        model: ROUTE,
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 16,
        ...over,
      },
    });
  const code = (res: { json: () => unknown }): unknown => {
    const body = res.json();
    if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
    const { error } = body;
    return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  };

  it('REQ-423: an external key over its rate is a 429 from the shared rate table', async () => {
    // Can wait out up to 11 s, so both calls land in one rate window.
    await awayFromMinuteEdge();
    const key = await mint({ rpm_limit: 1 });
    expect((await chat(key)).statusCode).toBe(200);
    const second = await chat(key);
    expect(second.statusCode).toBe(429);
    expect(code(second)).toBe('rate_limited');
  }, 20_000);

  it('REQ-423: an external key past its monthly budget is refused before any call', async () => {
    const key = await mint({ monthly_budget_micros: '0' });
    const before = calls;
    const res = await chat(key);
    expect(res.statusCode).toBe(402);
    expect(code(res)).toBe('budget_exhausted');
    expect(calls).toBe(before);
  });

  it('REQ-423: an external key can neither stream nor ask the auto router', async () => {
    const key = await mint();
    const before = calls;
    const stream = await chat(key, { stream: true });
    expect(stream.statusCode).toBe(400);
    expect(code(stream)).toBe('invalid_request');
    const auto = await chat(key, { model: 'auto' });
    expect(auto.statusCode).toBe(403);
    expect(code(auto)).toBe('model_not_allowed');
    expect(calls).toBe(before);
  });

  it('REQ-423: the minted key and its hash never reach a log line', async () => {
    lines.length = 0;
    const key = await mint();
    expect((await chat(key)).statusCode).toBe(200);
    await chat(key, { stream: true });
    await chat(`${key}x`);
    const text = lines.join('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(text).not.toContain(key);
    expect(text).not.toContain(hashKey(key));
  });
});

describe('REQ-423: migration 0022 refuses to add the key functions over an unsafe table', () => {
  it.each([
    [
      'the gateway login holds a column write on prism.keys',
      'GRANT UPDATE (enabled) ON prism.keys TO prism_gateway',
      'REVOKE UPDATE (enabled) ON prism.keys FROM prism_gateway',
      /must not write prism\.keys directly/,
    ],
    [
      'the gateway login holds a table write on prism.keys',
      'GRANT INSERT ON prism.keys TO prism_gateway',
      'REVOKE INSERT ON prism.keys FROM prism_gateway',
      /must not write prism\.keys directly/,
    ],
    [
      'a user trigger sits on prism.keys',
      `CREATE FUNCTION prism.keys_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
       CREATE TRIGGER keys_touch BEFORE INSERT ON prism.keys FOR EACH ROW EXECUTE FUNCTION prism.keys_touch()`,
      'DROP TRIGGER keys_touch ON prism.keys; DROP FUNCTION prism.keys_touch()',
      /must have no triggers/,
    ],
  ])(
    'when %s',
    async (_name, unsafe, undo, refusal) => {
      const own = await createPrismDb();
      try {
        await own.pool.query(UNDO_0028);
        await own.pool.query(UNDO_0027);
        await own.pool.query(UNDO_0026);
        await own.pool.query(UNDO_0025);
        await own.pool.query(UNDO_0024);
        await own.pool.query(UNDO_0023);
        await own.pool.query(UNDO_0022);
        await own.pool.query(unsafe);
        await expect(migratePrism({ databaseUrl: own.url })).rejects.toThrow(refusal);
        const fn = await own.pool.query<{ f: string | null }>(
          "SELECT to_regprocedure('prism.mint_external_key(text, text, text, text, text[], integer, bigint)')::text AS f",
        );
        expect(fn.rows[0]?.f).toBeNull();
        await own.pool.query(undo);
        expect(await migratePrism({ databaseUrl: own.url })).toEqual([
          '0022_external_keys',
          '0023_semantic_cache',
          '0024_route_requirements',
          '0025_route_cache',
          '0026_capture_per_workspace',
          '0027_partial_search_indexes',
          '0028_capture_settings_updated_at',
          '0029_workspace_retention',
        ]);
      } finally {
        await own.drop();
      }
    },
    60_000,
  );
});
