import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { hashKey } from '../../src/domain/keys.js';
import { BUNDLED_PACK_DIR, loadPackData, type PackData } from '../../src/domain/pack-data.js';
import { migrateAndSeed } from '../../src/migrate.js';
import { loadCatalog } from '../../src/repositories/catalog-repository.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import type { Catalog } from '../../src/services/ports.js';
import { startMockProvider, type MockProvider } from '../support/mock-providers.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let alpha: MockProvider;
let beta: MockProvider;
let pack: PackData;

beforeAll(async () => {
  [db, alpha, beta, pack] = await Promise.all([
    createPrismDb(),
    startMockProvider('alpha'),
    startMockProvider('beta'),
    loadPackData(BUNDLED_PACK_DIR),
  ]);
}, 60_000);

afterAll(async () => {
  await Promise.all([alpha.stop(), beta.stop()]);
  await db.drop();
});

function gatewayApp(catalog: Catalog | undefined): PrismFastify {
  const gateway = createGatewayService(
    { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 64, holdGraceMs: 30_000 },
    {
      keys: createKeyRepository(db.wide),
      meter: createMeterRepository(db.wide),
      upstream: createUpstreamClient({
        baseUrls: { alpha: alpha.baseUrl, beta: beta.baseUrl },
        apiKey: 'mock-key',
        maxResponseBytes: 1_048_576,
      }),
      requests: createRequestRepository(db.wide),
      ...(catalog === undefined ? {} : { catalog }),
      log: { info: () => undefined, warn: () => undefined },
      newId: randomUUID,
      now: () => performance.now(),
    },
  );
  return buildApp({ logger: pino({ level: 'silent' }), chat: createChatController(gateway) });
}

const call = (app: PrismFastify, key: string, model: string) =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${key}` },
    payload: { model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 },
  });

const versions = async () =>
  (
    await db.pool.query<{ alias: string; version: number }>(
      'SELECT alias, version FROM prism.routes ORDER BY alias, version',
    )
  ).rows.map((r) => `${r.alias}@${String(r.version)}`);

describe('Prism pack seed', () => {
  it('REQ-521: with nothing seeded the gateway keeps its built-in chains', async () => {
    expect(await loadCatalog(db.pool)).toBeUndefined();
    // So a production gateway on a database the pack never touched starts as before.
    expect(await createKeyRepository(db.pool).hasShowcaseKeys()).toBe(false);
  });

  it('REQ-521: seeds keys, prices and route version 1, and a second run applies nothing', async () => {
    const first = await migrateAndSeed({ databaseUrl: db.url, pack });
    expect(first.applied).toEqual([]);
    expect(first.pack).toEqual({ keys: 4, pricesChanged: 4, routesAdded: ['fast@1', 'smart@1'] });
    const again = await migrateAndSeed({ databaseUrl: db.url, pack });
    expect(again.pack).toEqual({ keys: 4, pricesChanged: 0, routesAdded: [] });
    expect(await versions()).toEqual(['fast@1', 'smart@1']);
    const keys = await db.pool.query(
      `SELECT id, origin, max_retries, semantic_cache, stream, rpm_limit,
              monthly_budget_micros::text AS budget, allowed_models
       FROM prism.keys WHERE origin = 'showcase' ORDER BY id`,
    );
    expect(keys.rows).toEqual(
      [...pack.keys]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((k) => ({
          id: k.id,
          origin: 'showcase',
          max_retries: 2,
          semantic_cache: true,
          stream: true,
          rpm_limit: k.rpmLimit,
          budget: k.monthlyBudgetMicros.toString(),
          allowed_models: k.allowedModels,
        })),
    );
    expect(await createKeyRepository(db.pool).hasShowcaseKeys()).toBe(true);
  }, 30_000);

  it('REQ-521: every seed key authenticates with its literal value and every alias resolves', async () => {
    const catalog = await loadCatalog(db.pool);
    expect(catalog?.routes).toEqual(pack.routes);
    const app = gatewayApp(catalog);
    try {
      for (const k of pack.keys) {
        expect(await createKeyRepository(db.pool).findByHash(hashKey(k.key))).toMatchObject({
          id: k.id,
          allowedModels: k.allowedModels,
        });
        // A zero budget can't hold a call, so that key proves itself by its rejection type.
        const expected = k.monthlyBudgetMicros === 0n ? 402 : 200;
        for (const alias of k.allowedModels) {
          const res = await call(app, k.key, alias);
          expect(res.statusCode, `${k.id} ${alias}`).toBe(expected);
          if (expected === 200) {
            expect(res.headers['x-prism-provider']).toBe(pack.routes[alias]?.[0]?.provider);
            expect(res.json<{ model: string }>().model).toBe(pack.routes[alias]?.[0]?.model);
          }
        }
      }
      expect((await call(app, 'prism-team-beta', 'smart')).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  }, 30_000);

  it('REQ-521: a changed chain adds version 2 and the gateway serves it', async () => {
    const swapped: PackData = {
      ...pack,
      routes: {
        ...pack.routes,
        fast: [
          { provider: 'beta', model: 'beta-small' },
          { provider: 'alpha', model: 'alpha-small' },
        ],
      },
    };
    const res = await migrateAndSeed({ databaseUrl: db.url, pack: swapped });
    expect(res.pack?.routesAdded).toEqual(['fast@2']);
    expect(await versions()).toEqual(['fast@1', 'fast@2', 'smart@1']);
    const app = gatewayApp(await loadCatalog(db.pool));
    try {
      const reply = await call(app, 'prism-team-alpha', 'fast');
      expect(reply.statusCode).toBe(200);
      expect(reply.headers['x-prism-provider']).toBe('beta');
    } finally {
      await app.close();
    }
  }, 30_000);

  it('REQ-521: the seed is one transaction, so a failing key leaves no new route or price', async () => {
    const before = await versions();
    const prices = await db.pool.query('SELECT * FROM prism.model_prices ORDER BY model');
    const broken: PackData = {
      ...pack,
      prices: {
        ...pack.prices,
        'alpha-small': { provider: 'alpha', inputPerMillion: 1n, outputPerMillion: 1n },
      },
      routes: { ...pack.routes, extra: [{ provider: 'alpha', model: 'alpha-small' }] },
      // Same value as team-alpha under another id: the unique key_hash refuses it last.
      keys: [
        ...pack.keys,
        {
          id: 'team-copy',
          key: 'prism-team-alpha',
          allowedModels: ['fast'],
          rpmLimit: 1,
          monthlyBudgetMicros: 0n,
        },
      ],
    };
    await expect(migrateAndSeed({ databaseUrl: db.url, pack: broken })).rejects.toThrow(/key_hash/);
    expect(await versions()).toEqual(before);
    expect((await db.pool.query('SELECT * FROM prism.model_prices ORDER BY model')).rows).toEqual(
      prices.rows,
    );
  }, 30_000);

  it('REQ-521: a route model with no price stops the gateway start, naming the model', async () => {
    await db.pool.query(`DELETE FROM prism.model_prices WHERE model = 'beta-large'`);
    await expect(loadCatalog(db.pool)).rejects.toThrow(/route smart names beta-large/);
  });
});
