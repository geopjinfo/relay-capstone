import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Logger } from 'pino';
import { buildApp } from './app.js';
import { createConnectionClient } from './clients/connection-client.js';
import { createUpstreamClient } from './clients/upstream-client.js';
import type { PrismConfig } from './config.js';
import { loadConsoleAssets } from './console-assets.js';
import { createConnectionHealth, HEALTH_WINDOW_MS } from './domain/connection-health.js';
import type { GatewayTracer } from './domain/tracing.js';
import { createAdminController } from './controllers/admin-controller.js';
import { createChatController } from './controllers/chat-controller.js';
import { createExternalKeyController } from './controllers/external-key-controller.js';
import type { Embedder } from './domain/embedding/embedder.js';
import { createLocalSecretCipher } from './provider-connection-dependencies.js';
import { createCacheRepository } from './repositories/cache-repository.js';
import { createCaptureAdmin, createCaptureRepository } from './repositories/capture-repository.js';
import { loadCatalog } from './repositories/catalog-repository.js';
import { createConnectionRepository } from './repositories/connection-repository.js';
import { createExternalKeyRepository, createKeyRepository } from './repositories/key-repository.js';
import { createMeterRepository } from './repositories/meter-repository.js';
import { createRequestRepository } from './repositories/request-repository.js';
import { createRouteRepository } from './repositories/route-repository.js';
import { createRunKeyRepository } from './repositories/run-key-repository.js';
import { createSemanticCacheRepository } from './repositories/semantic-cache-repository.js';
import { createByokTargets } from './services/byok-targets.js';
import { createExternalKeys } from './services/external-keys.js';
import { createGatewayService } from './services/gateway-service.js';
import { createProviderConnections } from './services/provider-connections.js';
import { createRequestLogService } from './services/request-log-service.js';
import { createRouteTester } from './services/route-test.js';
import { createRunKeys } from './services/run-keys.js';
import { createSemanticCache } from './services/semantic-cache.js';
import { startSweeper } from './services/sweep-service.js';
import { createWorkspaceRoutes } from './services/workspace-routes.js';
import type { PrismFastify } from './routes/chat-routes.js';

// Expired holds released per sweep statement; a full batch sweeps again at once.
const SWEEP_BATCH = 500;

export interface ComposeOptions {
  readonly pool: pg.Pool;
  readonly logger: Logger;
  /**
   * `host:port` pairs the provider connection client may reach although they are private, for a
   * test provider on loopback (REQ-427). main.ts never sets it, so production allows none.
   */
  readonly connectionAllow?: readonly string[];
  /** The loaded embedding model; the caller loads it first and closes it after stop (REQ-525). */
  readonly embedder?: Embedder;
  /** Spans for each chat call and upstream attempt (REQ-425); main.ts passes one when OTEL is on. */
  readonly tracer?: GatewayTracer;
}

export interface ComposedGateway {
  readonly app: PrismFastify;
  /** Stops the sweepers and the connection client; the caller closes the app first and the pool after. */
  stop(): Promise<void>;
}

/** Data sources -> services -> routes, as main.ts runs them, over a pool the caller checked. */
export async function composeGateway(
  config: PrismConfig,
  options: ComposeOptions,
): Promise<ComposedGateway> {
  const { pool, logger, embedder } = options;
  const meter = createMeterRepository(pool);
  const requests = createRequestRepository(pool);
  const cache = createCacheRepository(pool);
  const capture = createCaptureRepository(pool);
  const upstream = createUpstreamClient(config.upstream);
  const catalog = await loadCatalog(pool);
  logger.info(
    catalog === undefined
      ? { catalog: 'built-in' }
      : { catalog: 'pack', aliases: Object.keys(catalog.routes).sort() },
    'alias chains loaded',
  );
  // Fires in stop(), so a provider call still open then ends with the process.
  const stopping = new AbortController();
  const connectionSettings = config.providerConnections;
  // The byok allowlist calls out through the same guarded client as workspace connections.
  const connectionClient =
    connectionSettings === undefined && config.byok === undefined
      ? undefined
      : createConnectionClient({
          timeoutMs: config.gateway.attemptTimeoutMs,
          maxResponseBytes: config.upstream.maxResponseBytes,
          signal: stopping.signal,
          log: logger,
          ...(options.connectionAllow === undefined ? {} : { allow: options.connectionAllow }),
        });
  const byok =
    config.byok === undefined || connectionClient === undefined
      ? undefined
      : createByokTargets({
          allowlist: config.byok.allowlist,
          complete: (baseUrl, apiKey, request, api) =>
            connectionClient.complete(baseUrl, apiKey, request, api),
        });
  if (byok !== undefined) logger.info({ byok_models: byok.models }, 'byok targets loaded');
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
  // Only workspace connections have a breaker (REQ-421); the built-in chains keep their own retries.
  const health =
    connections === undefined
      ? undefined
      : createConnectionHealth({ ...config.breaker, windowMs: HEALTH_WINDOW_MS }, () =>
          performance.now(),
        );
  const keys = createKeyRepository(pool);
  const gateway = createGatewayService(config.gateway, {
    keys,
    externalKeys: config.externalKeys,
    ...(connections === undefined ? {} : { connections: connections.service }),
    ...(health === undefined ? {} : { health }),
    ...(byok === undefined ? {} : { byok }),
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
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
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(connections === undefined
      ? {}
      : { connections: { ...connections, ...(health === undefined ? {} : { health }) } }),
    ...(routes === undefined
      ? {}
      : {
          routes: {
            ...routes,
            tester: createRouteTester({
              keys,
              routes: routeRepo ?? { find: () => Promise.resolve(undefined) },
              gateway,
              now: () => performance.now(),
            }),
          },
        }),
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

  return {
    app,
    async stop() {
      await sweeper.stop();
      await cachePurge.stop();
      await semanticPurge.stop();
      await capturePurge.stop();
      stopping.abort();
      await connectionClient?.close();
    },
  };
}
