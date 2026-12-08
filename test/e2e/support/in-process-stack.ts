import { readFileSync } from 'node:fs';
import { createLocalKekSealer, createLocalSecretCipher } from '@relay/clients';
import {
  pendingApprovalCount,
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  loadSeeds,
} from '@relay/db';
import { EXTENSION_CATALOG_FILE, loadCatalog, loadExtensionCatalog } from '@relay/engine';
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

// The api and the product worker in this process (one of each unless `apis` or `workers` asks
// for more, REQ-262, or `startApiStack` asks for the api alone), built from the same functions their main.ts files call, on one test database,
// so the pack's own scripts can run against a real port (REQ-026, D-134). What differs from
// main.ts, on purpose:
// - every replica shares this process's module state, so the stack proves shared database
//   state, not the absence of module-level caches;
// - the api has no metrics listener (API_METRICS_PORT can't be 0) and no signal handlers;
// - the worker drains for 2 s, not 30, so a failed run can't outlast the test's teardown;
// - neither starts tracing, which is off unless OTEL_ENABLED is set;
// - the worker polls every 100 ms; AI_BASE_URL is the default, which nothing here serves,
//   because no smoke check runs an ai node.

export const STACK_TOKEN = 'pack-e2e-token-'.padEnd(43, 'x');
const WORKER_DRAIN_MS = 2_000;
/** Above the workers' drain (in parallel) plus closing the apis, pools and listeners. */
export const STACK_STOP_MS = WORKER_DRAIN_MS + 10_000;

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../pack/data/${name}`, import.meta.url), 'utf8'));

export interface InProcessStack {
  /** The first api's base URL, e.g. http://127.0.0.1:41234. */
  readonly url: string;
  /** Every api's base URL, one per replica, in start order (REQ-262). */
  readonly urls: readonly string[];
  /** The first worker's `GET /metrics` URL, on its own listener as in production (D-121). */
  readonly workerMetricsUrl: string;
  /** Every worker's `GET /metrics` URL, in start order. */
  readonly workerMetricsUrls: readonly string[];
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

type StackOptions = {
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
  /** Api replicas, each with its own pool and listener as separate processes would have; 1 if absent. */
  readonly apis?: number;
  /** Workers, each with its own id, pool and metrics listener; 1 if absent. */
  readonly workers?: number;
  /** The extension catalog on, as RELAY_EXT_CATALOG does under production, for api and workers. */
  readonly extensionCatalog?: boolean;
};

/** The api and workers as asked; the callers below check what each needs. */
async function start(opts: StackOptions): Promise<Omit<InProcessStack, 'workerMetricsUrl'>> {
  const extension =
    opts.extensionCatalog === true ? loadExtensionCatalog(EXTENSION_CATALOG_FILE) : null;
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
    // Shut down in the order main.ts would: workers drain, then the apis, then the pools.
    // Workers stop together, as separate processes would, before any pool or listener closes.
    const workerLoops: (() => Promise<unknown>)[] = [];
    const workerStops: (() => Promise<unknown>)[] = [
      async () => {
        const ended = await Promise.allSettled(workerLoops.map((stop) => stop()));
        const failed = ended.find((r) => r.status === 'rejected');
        if (failed !== undefined) throw failed.reason;
      },
    ];
    const apiStops: (() => Promise<unknown>)[] = [];
    cleanups.unshift(
      () => closeAll(workerStops),
      () => closeAll(apiStops),
    );
    const urls: string[] = [];
    for (let i = 0; i < (opts.apis ?? 1); i += 1) {
      // Every replica but the first has its own pool, as a separate process would.
      const apiPool =
        i === 0
          ? pool
          : createPool(config.database, {
              onIdleClientError: (err) => {
                logger.warn({ err }, 'idle database client failed');
              },
            });
      if (i > 0) cleanups.push(() => apiPool.end());
      const apiDb = i === 0 ? db : createDb(apiPool);
      const metrics = createApiMetrics({
        pool: () => ({
          total: apiPool.totalCount,
          idle: apiPool.idleCount,
          waiting: apiPool.waitingCount,
        }),
        approvalsPending: () => pendingApprovalCount(apiDb),
        log: logger,
      });
      const wired = wireApi({
        db: apiDb,
        catalog: loadCatalog(readPack('node_catalog.json')),
        ...(extension === null ? {} : { extension }),
        logger,
        state: { draining: false },
        metrics,
        // As main.ts wires it, so RELAY_SECRETS and the stores sealed under it work here too.
        ...(config.secrets === null
          ? {}
          : {
              secretCipher: createLocalSecretCipher(
                config.secrets.current,
                config.secrets.previous,
              ),
              totpSealer: createLocalKekSealer(config.secrets.current, config.secrets.previous),
            }),
        ...(opts.apiEnv === undefined
          ? {}
          : {
              flags: { profile: config.profile, flags: [...config.flags] },
              catalogFiles: catalogFilesFor(readPack('node_catalog.json'), extension !== null),
            }),
        // A parked call_workflow step's child starts within a worker poll here (REQ-285).
        childRunPollMs: 100,
      });
      const app = buildApi(config, {
        ...wired,
        metrics,
        version: readApiVersion(),
        ...(opts.consoleDir === undefined ? {} : { consoleDir: opts.consoleDir }),
      });
      // As main.ts does: the router starts after listen and stops before the app closes.
      apiStops.push(async () => {
        await wired.childRuns?.stop();
        await app.close();
      });
      urls.push(await app.listen({ host: '127.0.0.1', port: 0 }));
      wired.childRuns?.start();
    }

    const workerMetricsUrls: string[] = [];
    for (let i = 0; i < (opts.workers ?? 1); i += 1) {
      const workerConfig = loadWorkerConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        DATABASE_URL: opts.workerDatabaseUrl ?? opts.databaseUrl,
        WORKER_POLL_MS: '100',
        WORKER_DRAIN_MS: String(WORKER_DRAIN_MS),
        WORKER_METRICS_PORT: '0',
        MOCK_WORLD_URL: opts.mockWorldUrl,
        AI_MODEL: 'alpha-small',
        AI_API_KEY: 'mock-key',
        // The worker reads the flag itself: that wiring is what this option exercises.
        ...(extension === null ? {} : { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' }),
        ...opts.workerEnv,
        // After the caller's env, so every worker keeps its own id.
        WORKER_ID: i === 0 ? 'pack-e2e' : `pack-e2e-${String(i + 1)}`,
      });
      const worker = composeWorker(workerConfig);
      workerLoops.push(() => worker.shutdown.stop());
      workerStops.push(() => worker.shutdown.close());
      const metricsServer = await startMetricsServer(
        worker.metrics.registry,
        workerConfig.metrics,
        worker.logger,
      );
      workerStops.push(() => metricsServer.close());
      workerMetricsUrls.push(
        `http://${workerConfig.metrics.host}:${String(metricsServer.port)}/metrics`,
      );
    }
    const [url] = urls;
    if (url === undefined) throw new Error('a stack needs at least one api');
    return { url, urls, workerMetricsUrls, stop: () => closeAll(cleanups) };
  } catch (err) {
    await closeAll(cleanups).catch((cleanupErr: unknown) => {
      logger.warn({ err: cleanupErr }, 'cleanup after a failed start failed');
    });
    throw err;
  }
}

export async function startStack(opts: StackOptions): Promise<InProcessStack> {
  if (opts.workers === 0) throw new Error('startStack needs a worker; startApiStack runs none');
  const stack = await start(opts);
  const [workerMetricsUrl] = stack.workerMetricsUrls;
  if (workerMetricsUrl === undefined) {
    // Unreachable with a worker asked for; stop what started, and report this, not the stop.
    await stack.stop().catch(() => undefined);
    throw new Error('a stack needs at least one worker');
  }
  return { ...stack, workerMetricsUrl };
}

/** What `startApiStack` gives back: the api replicas and a stop, with no worker in process. */
export interface ApiStack {
  readonly url: string;
  readonly urls: readonly string[];
  stop(): Promise<void>;
}

/** The api alone, for tests that run their workers as real processes to kill them (REQ-477). */
export async function startApiStack(
  opts: Omit<StackOptions, 'workers' | 'workerEnv' | 'workerDatabaseUrl' | 'mockWorldUrl'>,
): Promise<ApiStack> {
  // Only a worker reads the mock world's address, and none runs here.
  const { url, urls, stop } = await start({ ...opts, mockWorldUrl: '', workers: 0 });
  return { url, urls, stop };
}
