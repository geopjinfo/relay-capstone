import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { API_KEY_SCOPES } from '@relay/contract';
import { createDb, createPool } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { ROUTE_SCOPES, scopeFor } from '../../../src/routes/route-scopes.js';
import { wireApi } from '../../../src/wiring.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);

const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@127.0.0.1:1/relay',
  RELAY_DEMO_TOKEN: 't'.repeat(43),
});

describe('route scopes', () => {
  it('REQ-212: the scope table lists exactly the platform routes the api registers', async () => {
    // A pool that never connects: wiring only builds objects, nothing queries.
    const pool = createPool(
      {
        connectionString: 'postgres://relay:relay@127.0.0.1:1/relay',
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 1_000,
        idleInTransactionTimeoutMs: 1_000,
      },
      { onIdleClientError: () => undefined },
    );
    const deps = wireApi({
      db: createDb(pool),
      catalog,
      logger: pino({ level: 'silent' }),
      state: { draining: false },
      compile: () => Promise.reject(new Error('unused')),
    });
    const seen: string[] = [];
    // The real buildApi, with a hook in the platform group that records each route it adds.
    const app = buildApi(config, {
      ...deps,
      platformRoutes: [
        (platform) => {
          platform.addHook('onRoute', (r) => {
            for (const m of [r.method].flat()) if (m !== 'HEAD') seen.push(`${m} ${r.url}`);
          });
        },
        ...deps.platformRoutes,
      ],
    });
    await app.ready();
    await app.close();
    await pool.end();
    expect([...new Set(seen)].sort()).toEqual(Object.keys(ROUTE_SCOPES).sort());
  });

  it('REQ-212: HEAD needs the GET scope and an unknown route has none', () => {
    expect(scopeFor('HEAD', '/runs')).toBe('runs:read');
    expect(scopeFor('DELETE', '/runs')).toBeNull();
    expect(scopeFor('GET', undefined)).toBeNull();
  });

  it("REQ-212: the table's CHECK lists the contract scopes, in order", () => {
    const sql = readFileSync(
      new URL('../../../../../packages/db/migrations/0004_api_keys.sql', import.meta.url),
      'utf8',
    );
    const list = /scopes <@ ARRAY\[([^\]]+)\]/.exec(sql)?.[1];
    expect(list?.match(/'[^']+'/g)?.map((s) => s.slice(1, -1))).toEqual([...API_KEY_SCOPES]);
  });
});
