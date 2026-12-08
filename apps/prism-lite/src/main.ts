import { randomUUID } from 'node:crypto';
import { buildApp } from './app.js';
import { createConnectionClient } from './clients/connection-client.js';
import { EmbedderFileError, loadOnnxEmbedder } from './clients/onnx-embedder.js';
import { createUpstreamClient } from './clients/upstream-client.js';
import { ConfigError, loadPrismConfig, type PrismConfig } from './config.js';
import { loadConsoleAssets } from './console-assets.js';
import { createAdminController } from './controllers/admin-controller.js';
import { createChatController } from './controllers/chat-controller.js';
import { createPrismPool } from './database.js';
import { createExternalKeyController } from './controllers/external-key-controller.js';
import { createExternalKeys } from './services/external-keys.js';
import { createLogger } from './logger.js';
import { createLocalSecretCipher } from './provider-connection-dependencies.js';
import { createCacheRepository } from './repositories/cache-repository.js';
import { createCaptureAdmin, createCaptureRepository } from './repositories/capture-repository.js';
import { loadCatalog } from './repositories/catalog-repository.js';
import { createConnectionRepository } from './repositories/connection-repository.js';
import { createExternalKeyRepository, createKeyRepository } from './repositories/key-repository.js';
import { createMeterRepository } from './repositories/meter-repository.js';
import { createRequestRepository } from './repositories/request-repository.js';
import { createSemanticCacheRepository } from './repositories/semantic-cache-repository.js';
import { createSemanticCache } from './services/semantic-cache.js';
import { createGatewayService } from './services/gateway-service.js';
import { createProviderConnections } from './services/provider-connections.js';
import { createWorkspaceRoutes } from './services/workspace-routes.js';
import { createRunKeys } from './services/run-keys.js';
import { createRunKeyRepository } from './repositories/run-key-repository.js';
import { createRouteRepository } from './repositories/route-repository.js';
import { createRequestLogService } from './services/request-log-service.js';
import { startSweeper } from './services/sweep-service.js';

// Expired holds released per sweep statement; a full batch sweeps again at once.
const SWEEP_BATCH = 500;

// Composition root: config -> data sources -> services -> routes.
function configOrExit(): PrismConfig {
  try {
    return loadPrismConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

const config = configOrExit();
const logger = createLogger(config.logLevel);
// Loaded before anything else opens, so a wrong or missing model file stops the start (REQ-525).
async function embedderOrExit() {
  if (config.embedder === undefined) return undefined;
  try {
    return await loadOnnxEmbedder(config.embedder);
  } catch (err) {
    if (!(err instanceof EmbedderFileError)) throw err;
    logger.fatal({ err }, 'embedding model refused');
    process.exit(1);
  }
}
const embedder = await embedderOrExit();
if (embedder !== undefined) {
  logger.info({ model: embedder.model, dimensions: embedder.dimensions }, 'embedder ready');
}
const pool = await createPrismPool(
  config.databaseUrl,
  config.providerConnections !== undefined,
  config.externalKeys,
);
pool.on('error', (err) => {
  logger.warn({ err }, 'idle database client lost');
});
const meter = createMeterRepository(pool);
const requests = createRequestRepository(pool);
const cache = createCacheRepository(pool);
const capture = createCaptureRepository(pool);
const upstream = createUpstreamClient(config.upstream);
const keys = createKeyRepository(pool);
// Pack keys are public in the repo, so they must never be live on a production gateway, even if
// the migrate job was run without RELAY_PROFILE (D-1091).
if (config.profile === 'production' && (await keys.hasShowcaseKeys())) {
  logger.fatal('showcase keys exist in prism.keys; a production gateway never serves them');
  await pool.end();
  process.exit(1);
}
const catalog = await loadCatalog(pool);
logger.info(
  catalog === undefined
    ? { catalog: 'built-in' }
    : { catalog: 'pack', aliases: Object.keys(catalog.routes).sort() },
  'alias chains loaded',
);
const connectionSettings = config.providerConnections;
const connectionClient =
  connectionSettings === undefined
    ? undefined
    : createConnectionClient({
        timeoutMs: config.gateway.attemptTimeoutMs,
        maxResponseBytes: config.upstream.maxResponseBytes,
      });
const connections =
  connectionSettings === undefined || connectionClient === undefined
    ? undefined
    : {
        adminToken: connectionSettings.adminToken,
        service: createProviderConnections({
          repo: createConnectionRepository(pool),
          cipher: createLocalSecretCipher(
            connectionSettings.keks.current,
            connectionSettings.keks.previous,
          ),
          allowlist: connectionSettings.allowlist,
          probe: (baseUrl, apiKey, models, api) =>
            connectionClient.probe(baseUrl, apiKey, models, api),
          complete: (baseUrl, apiKey, request, api) =>
            connectionClient.complete(baseUrl, apiKey, request, api),
          newId: randomUUID,
          log: logger,
        }),
      };
// Workspace routes ride on the connections they name (REQ-415).
const routeRepo = connections === undefined ? undefined : createRouteRepository(pool);
const routes =
  connections === undefined || routeRepo === undefined
    ? undefined
    : {
        adminToken: connections.adminToken,
        service: createWorkspaceRoutes({
          repo: routeRepo,
          models: (workspaceId, id) => connections.service.models(workspaceId, id),
        }),
      };
const runKeys =
  connections === undefined || connectionSettings === undefined
    ? undefined
    : {
        adminToken: connections.adminToken,
        service: createRunKeys({
          repo: createRunKeyRepository(pool),
          limits: connectionSettings.runKey,
        }),
      };
// The semantic cache needs the embedder; config refuses a threshold without it (REQ-524).
const semanticStore = createSemanticCacheRepository(pool);
const semantic =
  config.semanticCache === undefined || embedder === undefined
    ? undefined
    : createSemanticCache(config.semanticCache, {
        store: semanticStore,
        embedder,
        log: logger,
        now: () => performance.now(),
      });
const gateway = createGatewayService(config.gateway, {
  keys,
  externalKeys: config.externalKeys,
  ...(connections === undefined ? {} : { connections: connections.service }),
  ...(routeRepo === undefined ? {} : { routes: routeRepo }),
  meter,
  upstream,
  streamer: upstream,
  requests,
  cache,
  ...(semantic === undefined ? {} : { semantic }),
  capture,
  ...(catalog === undefined ? {} : { catalog }),
  log: logger,
  newId: randomUUID,
  now: () => performance.now(),
});
const app = buildApp({
  logger,
  chat: createChatController(gateway),
  ...(connections === undefined ? {} : { connections }),
  ...(routes === undefined ? {} : { routes }),
  ...(runKeys === undefined ? {} : { runKeys }),
  // Config refuses external keys without provider connections, so connections is set here.
  ...(config.externalKeys && connections !== undefined
    ? {
        externalKeys: {
          adminToken: connections.adminToken,
          controller: createExternalKeyController(
            createExternalKeys({
              repo: createExternalKeyRepository(pool),
              routeExists: async (workspaceId, route) =>
                (await connections.service.resolve(workspaceId, route)) !== undefined,
              newId: randomUUID,
            }),
          ),
        },
      }
    : {}),
  ...(config.adminToken === undefined
    ? {}
    : {
        admin: createAdminController(
          config.adminToken,
          createRequestLogService(requests),
          createCaptureAdmin(pool),
        ),
        ...(config.opsConsole ? { console: loadConsoleAssets() } : {}),
      }),
});
const sweeper = startSweeper({
  sweep: (limit) => meter.sweep(limit),
  everyMs: config.sweepMs,
  batch: SWEEP_BATCH,
  log: logger,
});

// Expired cache and answer-replay entries (REQ-570) go on the same cadence; with both off there
// are none to find.
const cachePurge = startSweeper({
  sweep: (limit) => cache.purge(limit),
  everyMs: config.sweepMs,
  batch: SWEEP_BATCH,
  label: { done: 'purged expired cache entries', failed: 'cache purge failed' },
  log: logger,
});

// Expired semantic cache entries (REQ-524) run even with the cache off, so entries left from
// when it was on still go once they expire.
const semanticPurge = startSweeper({
  sweep: (limit) => semanticStore.purge(limit),
  everyMs: config.sweepMs,
  batch: SWEEP_BATCH,
  label: { done: 'purged expired semantic cache entries', failed: 'semantic cache purge failed' },
  log: logger,
});

// Captured prompts past their own retention (REQ-419); with capture never on there are none.
const capturePurge = startSweeper({
  sweep: (limit) => capture.purge(limit),
  everyMs: config.sweepMs,
  batch: SWEEP_BATCH,
  label: { done: 'purged captured prompts', failed: 'capture purge failed' },
  log: logger,
});

let draining = false;
async function shutdown(signal: string): Promise<void> {
  if (draining) {
    logger.warn({ signal }, 'second signal during drain, exiting now');
    process.exit(1);
  }
  draining = true;
  logger.info({ signal, drain_ms: config.http.drainMs }, 'draining');
  const deadline = setTimeout(() => {
    logger.error('drain deadline passed, exiting');
    process.exit(1);
  }, config.http.drainMs);
  deadline.unref();
  try {
    // In-flight calls settle their holds before the pool closes; any left are swept later.
    await app.close();
    await sweeper.stop();
    await cachePurge.stop();
    await semanticPurge.stop();
    await capturePurge.stop();
    await connectionClient?.close();
    await embedder?.close();
    await pool.end();
  } catch (err) {
    logger.error({ err }, 'shutdown failed');
    process.exit(1);
  }
  logger.info('stopped');
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, (s) => void shutdown(s));
}

await app.listen({ host: config.http.host, port: config.http.port });
