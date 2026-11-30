import { readFileSync } from 'node:fs';
import {
  pendingApprovalCount,
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  loadSeeds,
} from '@relay/db';
import { flagOn } from '@relay/contract';
import { loadCatalogs } from '@relay/engine';
import { buildApi } from '../../../apps/api/src/app.js';
import { loadApiConfig } from '../../../apps/api/src/config.js';
import { catalogFilesFor } from '../../../apps/api/src/lib/catalog-files.js';
import { createLogger } from '../../../apps/api/src/observability/logger.js';
import { createApiMetrics } from '../../../apps/api/src/observability/metrics.js';
import { readApiVersion } from '../../../apps/api/src/version.js';
import { wireApi } from '../../../apps/api/src/wiring.js';
import { composeWorker } from '../../../apps/worker/src/compose.js';
import { loadWorkerConfig } from '../../../apps/worker/src/config.js';
import { startMetricsServer } from '../../../apps/worker/src/observability/metrics-server.js';

// The api and the product worker in this process, built from the same functions their main.ts
// files call, on one test database, so the pack's own scripts can run against a real port
// (REQ-026, D-134). What differs from main.ts, on purpose:
// - the api has no metrics listener (API_METRICS_PORT can't be 0) and no signal handlers;
// - the worker drains for 2 s, not 30, so a failed run can't outlast the test's teardown;
// - neither starts tracing, which is off unless OTEL_ENABLED is set;
// - the worker polls every 100 ms; AI_BASE_URL is the default, which nothing here serves,
//   because no smoke check runs an ai node.

export const STACK_TOKEN = 'pack-e2e-token-'.padEnd(43, 'x');
const WORKER_DRAIN_MS = 2_000;
/** Above the worker's drain plus closing the api, pools and listener. */
export const STACK_STOP_MS = WORKER_DRAIN_MS + 10_000;

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../pack/data/${name}`, import.meta.url), 'utf8'));

export interface InProcessStack {
  /** The api's base URL, e.g. http://127.0.0.1:41234. */
  readonly url: string;
  /** The worker's `GET /metrics` URL, on its own listener as in production (D-121). */
  readonly workerMetricsUrl: string;
  stop(): Promise<void>;
}

/** Runs every step, even after one throws, then throws the first error. */
async function closeAll(steps: readonly (() => Promise<unknown>)[]): Promise<void> {
  let first: Error | undefined;
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      first ??= err instanceof Error ? err : new Error('stack cleanup failed', { cause: err });
    }
  }
  if (first !== undefined) throw first;
}

export async function startStack(opts: {
  readonly databaseUrl: string;
  /** The worker's own connection, to run it as another database role (REQ-218); the api's if absent. */
  readonly workerDatabaseUrl?: string;
  readonly mockWorldUrl: string;
  /** The built console to serve under /console/, as main.ts does; left out, there is none. */
  readonly consoleDir?: string;
  /** More worker env, such as RELAY_PROFILE=production for the SSRF guard (REQ-268). */
  readonly workerEnv?: Readonly<Record<string, string>>;
  /** More api env, such as RELAY_PROFILE=production with RELAY_EXT_CATALOG (REQ-623). */
  readonly apiEnv?: Readonly<Record<string, string>>;
}): Promise<InProcessStack> {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    DATABASE_URL: opts.databaseUrl,
    RELAY_DEMO_TOKEN: STACK_TOKEN,
    ...opts.apiEnv,
  });
  const logger = createLogger(config.log);
  const pool = createPool(config.database, {
    onIdleClientError: (err) => {
      logger.warn({ err }, 'idle database client failed');
    },
  });
  const cleanups: (() => Promise<unknown>)[] = [() => pool.end()];
  try {
    const db = createDb(pool);
    // The migrate step publishes the seeds before the api starts (D-026).
    // Seeds belong to the default workspace; naming it lets a run as relay_api seed (REQ-219).
    await loadSeeds(
      createUnitOfWork(db, createRepositories, { workspaceId: DEFAULT_WORKSPACE_ID }),
      {
        catalog: readPack('node_catalog.json'),
        seeds: readPack('seed_workflows.json'),
      },
    );
    const metrics = createApiMetrics({
      pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
      approvalsPending: () => pendingApprovalCount(db),
      log: logger,
    });
    // As main.ts: the extension catalog only with RELAY_EXT_CATALOG (REQ-207).
    const packCatalog = readPack('node_catalog.json');
    const catalogs = loadCatalogs(packCatalog, {
      extension: flagOn(config.flags, 'RELAY_EXT_CATALOG'),
    });
    const app = buildApi(config, {
      ...wireApi({
        db,
        catalog: catalogs.pack,
        extension: catalogs.extension,
        logger,
        state: { draining: false },
        metrics,
        ...(opts.apiEnv === undefined
          ? {}
          : {
              flags: { profile: config.profile, flags: [...config.flags] },
              catalogFiles: catalogFilesFor(packCatalog, catalogs.extension !== null),
            }),
      }),
      metrics,
      version: readApiVersion(),
      ...(opts.consoleDir === undefined ? {} : { consoleDir: opts.consoleDir }),
    });
    cleanups.unshift(() => app.close());
    const url = await app.listen({ host: '127.0.0.1', port: 0 });

    const workerConfig = loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: opts.workerDatabaseUrl ?? opts.databaseUrl,
      WORKER_ID: 'pack-e2e',
      WORKER_POLL_MS: '100',
      WORKER_DRAIN_MS: String(WORKER_DRAIN_MS),
      WORKER_METRICS_PORT: '0',
      MOCK_WORLD_URL: opts.mockWorldUrl,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      ...opts.workerEnv,
    });
    const worker = composeWorker(workerConfig);
    cleanups.unshift(
      () => worker.shutdown.stop(),
      () => worker.shutdown.close(),
    );
    const metricsServer = await startMetricsServer(
      worker.metrics.registry,
      workerConfig.metrics,
      worker.logger,
    );
    cleanups.splice(2, 0, () => metricsServer.close());
    return {
      url,
      workerMetricsUrl: `http://${workerConfig.metrics.host}:${String(metricsServer.port)}/metrics`,
      stop: () => closeAll(cleanups),
    };
  } catch (err) {
    await closeAll(cleanups).catch((cleanupErr: unknown) => {
      logger.warn({ err: cleanupErr }, 'cleanup after a failed start failed');
    });
    throw err;
  }
}
