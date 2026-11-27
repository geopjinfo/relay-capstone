import { createDb, createPool, pingDatabase } from '@relay/db';
import { buildApi } from './app.js';
import { ConfigError, loadApiConfigFromProcess, type ApiConfig } from './config.js';
import { createOpsController } from './controllers/ops-controller.js';
import { createLogger } from './observability/logger.js';
import { createApiMetrics } from './observability/metrics.js';
import { startMetricsServer } from './observability/metrics-server.js';
import { startTracing } from './observability/tracing.js';
import { opsRoutes } from './routes/ops-routes.js';
import { createReadinessService, type DrainState } from './services/readiness-service.js';
import { createShutdown } from './shutdown.js';

/** /ready must answer well inside a probe's usual 1 to 5 s timeout. */
const READY_PING_TIMEOUT_MS = 1_000;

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
const tracing = await startTracing({ ...config.otel, serviceName: 'relay-api' });
const pool = createPool(config.database, {
  onIdleClientError: (err) => {
    logger.warn({ err }, 'idle database client lost');
  },
});
const db = createDb(pool);
const metrics = createApiMetrics({
  pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
});
const state: DrainState = { draining: false };

const readiness = createReadinessService({
  state,
  ping: () => pingDatabase(db),
  timeoutMs: READY_PING_TIMEOUT_MS,
});
const app = buildApi(config, {
  logger,
  platformRoutes: [],
  publicRoutes: [opsRoutes(createOpsController(readiness))],
  metrics,
});
// Its own listener, before the api's, so a port clash fails the start (SAD 11).
const metricsServer = await startMetricsServer(metrics.registry, config.metrics, logger);

const shutdown = createShutdown({
  state,
  drainMs: config.http.drainMs,
  logger,
  closeServer: () => app.close(),
  // Tracing last, so the drain's spans are flushed.
  closeResources: [() => db.destroy(), () => metricsServer.close(), () => tracing.shutdown()],
  exit: (code) => process.exit(code),
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

await app.listen({ host: config.http.host, port: config.http.port });
