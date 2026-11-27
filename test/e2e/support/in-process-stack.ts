import { readFileSync } from 'node:fs';
import { createDb, createPool, createRepositories, createUnitOfWork, loadSeeds } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { buildApi } from '../../../apps/api/src/app.js';
import { loadApiConfig } from '../../../apps/api/src/config.js';
import { createLogger } from '../../../apps/api/src/observability/logger.js';
import { createApiMetrics } from '../../../apps/api/src/observability/metrics.js';
import { wireApi } from '../../../apps/api/src/wiring.js';
import { composeWorker } from '../../../apps/worker/src/compose.js';
import { loadWorkerConfig } from '../../../apps/worker/src/config.js';

// The api and the product worker in this process, wired exactly as their main.ts files wire
// them, on one test database, so the pack's own scripts can run against a real port (REQ-026).

export const STACK_TOKEN = 'pack-e2e-token-'.padEnd(43, 'x');

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../pack/data/${name}`, import.meta.url), 'utf8'));

export interface InProcessStack {
  /** The api's base URL, e.g. http://127.0.0.1:41234. */
  readonly url: string;
  /** The worker's Prometheus text, read from its registry. */
  workerMetrics(): Promise<string>;
  stop(): Promise<void>;
}

export async function startStack(opts: {
  readonly databaseUrl: string;
  readonly mockWorldUrl: string;
}): Promise<InProcessStack> {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: opts.databaseUrl,
    RELAY_DEMO_TOKEN: STACK_TOKEN,
  });
  const pool = createPool(config.database, { onIdleClientError: () => undefined });
  const db = createDb(pool);
  // The migrate step publishes the seeds before the api starts (D-026).
  await loadSeeds(createUnitOfWork(db, createRepositories), {
    catalog: readPack('node_catalog.json'),
    seeds: readPack('seed_workflows.json'),
  });
  const metrics = createApiMetrics({
    pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
  });
  const app = buildApi(config, {
    ...wireApi({
      db,
      catalog: loadCatalog(readPack('node_catalog.json')),
      logger: createLogger({ level: 'error' }),
      state: { draining: false },
      metrics,
    }),
    metrics,
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });

  const worker = composeWorker(
    loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: opts.databaseUrl,
      WORKER_ID: 'pack-e2e',
      WORKER_POLL_MS: '100',
      MOCK_WORLD_URL: opts.mockWorldUrl,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
    }),
  );

  return {
    url,
    workerMetrics: () => worker.metrics.registry.metrics(),
    stop: async () => {
      await worker.shutdown.stop();
      await worker.shutdown.close();
      await app.close();
      await pool.end();
    },
  };
}
