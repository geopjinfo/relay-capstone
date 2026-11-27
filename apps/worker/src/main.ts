// The worker's composition root (CODING_STANDARDS 1.3): config, data sources, clients,
// executors, services and the poll loop, built once.
import { readFileSync } from 'node:fs';
import { HttpSideEffectClient, OpenAiCompatibleProvider } from '@relay/clients';
import { createDb, createPool, createRepositories, createUnitOfWork } from '@relay/db';
import {
  aiExecutor,
  approvalExecutor,
  conditionExecutor,
  delayExecutor,
  httpRequestExecutor,
  loadCatalog,
  notifyExecutor,
  orderActionExecutor,
} from '@relay/engine';
import { ConfigError, loadWorkerConfigFromProcess, type WorkerConfig } from './config.js';
import { createLogger } from './observability/logger.js';
import { createWorkerMetrics } from './observability/metrics.js';
import { startMetricsServer } from './observability/metrics-server.js';
import { startTracing, tracedAiProvider } from './observability/tracing.js';
import { onShutdownSignals } from './runner/shutdown.js';
import { createLeaseService } from './services/lease-service.js';
import { createStepService, type ExecutorRegistry } from './services/step-service.js';
import { startWorker, workerRetryPolicy } from './worker.js';

// Same depth from src/ and dist/, so both resolve to the repo's pack (SAD 6, catalog row).
const CATALOG_URL = new URL('../../../pack/data/node_catalog.json', import.meta.url);

function loadConfig(): WorkerConfig {
  try {
    return loadWorkerConfigFromProcess();
  } catch (err) {
    // No logger yet: one line to stderr naming the variables, then a failed start (REQ-070).
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

const config = loadConfig();
const logger = createLogger(config.log);
// Off by default; on, the SDK loads here, before the first claim (SAD 12).
const tracing = await startTracing({ ...config.otel, serviceName: 'relay-worker' });

const pool = createPool(config.database, {
  onIdleClientError: (err) => {
    logger.warn({ err }, 'idle database client failed');
  },
});
const uow = createUnitOfWork(createDb(pool), createRepositories, {
  onRollbackError: (err) => {
    logger.warn({ err }, 'rollback failed');
  },
  onDeadlockRetry: (err) => {
    logger.warn({ err }, 'deadlock, retrying transaction');
  },
});

const metrics = createWorkerMetrics({
  queueDepth: async () =>
    (await uow.transaction(async (repos) => ({ ok: true, depth: await repos.jobs.depthByState() })))
      .depth,
  pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
  log: logger,
});

const catalog = loadCatalog(JSON.parse(readFileSync(CATALOG_URL, 'utf8')));
const retry = workerRetryPolicy(config);
const client = new HttpSideEffectClient({
  timeoutMs: config.mockWorld.timeoutMs,
  maxResponseBytes: config.mockWorld.maxResponseBytes,
});
// mock, direct and prism all speak the OpenAI chat API; only the base URL and key differ.
const provider = tracedAiProvider(
  new OpenAiCompatibleProvider({
    baseUrl: config.ai.baseUrl,
    apiKey: config.ai.apiKey,
    maxResponseBytes: config.ai.maxResponseBytes,
  }),
);
const executors = {
  http_request: httpRequestExecutor({ client }),
  notify: notifyExecutor({ client, mockWorldUrl: config.mockWorld.baseUrl }),
  order_action: orderActionExecutor({ client, mockWorldUrl: config.mockWorld.baseUrl }),
  condition: conditionExecutor,
  delay: delayExecutor,
  approval: approvalExecutor,
  ai: aiExecutor({
    provider,
    model: config.ai.model,
    maxTokens: config.ai.maxTokens,
    timeoutMs: config.ai.timeoutMs,
  }),
} as const satisfies ExecutorRegistry;

const steps = createStepService({
  uow,
  catalog,
  executors,
  stepCeiling: config.engine.maxStepsCeiling,
  retry,
  metrics,
});
const leases = createLeaseService(uow, config.lease, { log: logger, metrics });
// Before the first claim, so a port clash fails the start instead of hiding the metrics.
const metricsServer = await startMetricsServer(metrics.registry, config.metrics, logger);
const worker = startWorker(config, {
  leases,
  logger,
  retry,
  runHandler: steps.runHandler,
  metrics,
});

onShutdownSignals(
  {
    stop: () => worker.stop(),
    close: async () => {
      await Promise.all([pool.end(), metricsServer.close()]);
      // Last, so spans from the drain are flushed.
      await tracing.shutdown().catch((err: unknown) => {
        logger.warn({ err }, 'trace flush failed');
      });
    },
  },
  logger,
);
