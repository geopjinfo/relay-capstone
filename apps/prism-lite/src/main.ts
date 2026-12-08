import { EmbedderFileError, loadOnnxEmbedder } from './clients/onnx-embedder.js';
import { ConfigError, loadPrismConfig, type PrismConfig } from './config.js';
import { composeGateway } from './compose.js';
import { createPrismPool } from './database.js';
import { createLogger } from './logger.js';
import { startTracing } from './observability/tracing.js';
import { createKeyRepository } from './repositories/key-repository.js';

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
const keys = createKeyRepository(pool);
// Pack keys are public in the repo, so they must never be live on a production gateway, even if
// the migrate job was run without RELAY_PROFILE (D-1091).
if (config.profile === 'production' && (await keys.hasShowcaseKeys())) {
  logger.fatal('showcase keys exist in prism.keys; a production gateway never serves them');
  await pool.end();
  process.exit(1);
}
const tracing = startTracing({ ...config.tracing, serviceName: 'prism-lite' });
const gateway = await composeGateway(config, {
  pool,
  logger,
  tracer: tracing.tracer,
  ...(embedder === undefined ? {} : { embedder }),
});

let draining = false;
async function shutdown(signal: string): Promise<void> {
  if (draining) {
    logger.warn({ signal }, 'second signal during drain, exiting now');
    process.exit(1);
  }
  draining = true;
  logger.info({ signal, drain_ms: config.http.drainMs }, 'draining');
  // The trace flush is bounded at 2 s on top of the drain; with the default 5 s drain both fit
  // compose's 10 s stop grace.
  const flushThenExit = (code: number) => {
    void tracing.shutdown().then((flush) => {
      if (flush !== 'flushed') logger.warn({ flush }, 'trace flush incomplete');
      process.exit(code);
    });
  };
  const deadline = setTimeout(() => {
    logger.error('drain deadline passed, exiting');
    flushThenExit(1);
  }, config.http.drainMs);
  deadline.unref();
  try {
    // In-flight calls settle their holds before the pool closes; any left are swept later.
    await gateway.app.close();
    await gateway.stop();
    await embedder?.close();
    await pool.end();
  } catch (err) {
    clearTimeout(deadline);
    logger.error({ err }, 'shutdown failed');
    flushThenExit(1);
    return;
  }
  clearTimeout(deadline);
  logger.info('stopped');
  flushThenExit(0);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, (s) => void shutdown(s));
}

await gateway.app.listen({ host: config.http.host, port: config.http.port });
