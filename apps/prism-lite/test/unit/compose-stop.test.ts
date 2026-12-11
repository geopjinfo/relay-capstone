import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type * as CatalogRepository from '../../src/repositories/catalog-repository.js';
import type { createConnectionClient } from '../../src/clients/connection-client.js';

type ClientOptions = Parameters<typeof createConnectionClient>[0];

const signals = vi.hoisted((): AbortSignal[] => []);

// No pack seeded, so compose needs no database; the sweepers only touch the pool on their timers.
vi.mock('../../src/repositories/catalog-repository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof CatalogRepository>()),
  loadCatalog: () => Promise.resolve(undefined),
}));

vi.mock('../../src/clients/connection-client.js', () => ({
  createConnectionClient: (options: ClientOptions) => {
    signals.push(options.signal);
    return {
      probe: () => Promise.reject(new Error('unused')),
      complete: () => Promise.reject(new Error('unused')),
      close: () => Promise.resolve(),
    };
  },
}));

const { composeGateway } = await import('../../src/compose.js');
const { loadPrismConfig } = await import('../../src/config.js');

const pool = new pg.Pool({ connectionString: 'postgres://relay:relay@localhost:5432/relay' });
// No database runs here; an idle client error must not crash the test process.
pool.on('error', () => undefined);

describe('prism-lite compose stop (D-2662)', () => {
  it('REQ-413 (D-2662): stop() aborts the signal the connection client calls providers with', async () => {
    const config = loadPrismConfig({
      PRISM_DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      RELAY_PROFILE: 'production',
      PRISM_BYOK_KEY: randomUUID() + randomUUID(),
      PRISM_BYOK_ALLOWLIST: JSON.stringify([
        {
          provider: 'example',
          baseUrl: 'https://models.example.com/v1',
          prices: { chat: { inputPerMillion: 1, outputPerMillion: 2 } },
        },
      ]),
    });
    const gateway = await composeGateway(config, { pool, logger: pino({ level: 'silent' }) });
    const signal = signals[0];
    expect(signal?.aborted).toBe(false);
    await gateway.stop();
    expect(signal?.aborted).toBe(true);
    await gateway.app.close();
    await pool.end();
  });
});
