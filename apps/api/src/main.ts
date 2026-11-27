import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDb, createPool } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { buildApi } from './app.js';
import { CONSOLE_DIST } from './console.js';
import { ConfigError, loadApiConfigFromProcess, type ApiConfig } from './config.js';
import { createLogger } from './observability/logger.js';
import { createApiMetrics } from './observability/metrics.js';
import { startMetricsServer } from './observability/metrics-server.js';
import { startTracing } from './observability/tracing.js';
import type { DrainState } from './services/readiness-service.js';
import { createShutdown } from './shutdown.js';
import { readApiVersion } from './version.js';
import { wireApi } from './wiring.js';

// Same depth from src/ and dist/, so dev and the built image both find the pack.
const CATALOG_URL = new URL('../../../pack/data/node_catalog.json', import.meta.url);

// Composition root (CODING_STANDARDS §10): config -> data sources -> services -> routes.
function configOrExit(): ApiConfig {
  try {
    return loadApiConfigFromProcess();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    // Before the logger exists, so plain stderr; the message names variables, never values.
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

const config = configOrExit();
const logger = createLogger(config.log);
const tracing = startTracing({ ...config.otel, serviceName: 'relay-api' });
const catalog = loadCatalog(JSON.parse(readFileSync(CATALOG_URL, 'utf8')));
const pool = createPool(config.database, {
  onIdleClientError: (err) => {
    logger.warn({ err }, 'idle database client lost');
  },
});
const db = createDb(pool);
const state: DrainState = { draining: false };
const metrics = createApiMetrics({
  pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
});
const app = buildApi(config, {
  ...wireApi({ db, catalog, logger, state, metrics }),
  metrics,
  version: readApiVersion(),
  consoleDir: fileURLToPath(CONSOLE_DIST),
});
// Its own listener, before the api's, so a port clash fails the start (SAD 11).
const metricsServer = await startMetricsServer(metrics.registry, config.metrics, logger);

const shutdown = createShutdown({
  state,
  drainMs: config.http.drainMs,
  logger,
  closeServer: () => app.close(),
  // Tracing last, so the drain's spans are flushed.
  closeResources: [
    () => db.destroy(),
    () => metricsServer.close(),
    // Bounded and never rejects: a collector that is down costs a warning, not exit 1.
    async () => {
      const outcome = await tracing.shutdown();
      if (outcome !== 'flushed') logger.warn({ outcome }, 'trace flush incomplete');
    },
  ],
  exit: (code) => process.exit(code),
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

await app.listen({ host: config.http.host, port: config.http.port });
