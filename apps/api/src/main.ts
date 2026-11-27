import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createDb, createPool } from '@relay/db';
import { loadCatalog } from '@relay/engine';
import { buildApi } from './app.js';
import { ConfigError, loadApiConfigFromProcess, type ApiConfig } from './config.js';
import { createLogger } from './observability/logger.js';
import type { DrainState } from './services/readiness-service.js';
import { createShutdown } from './shutdown.js';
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
const catalog = loadCatalog(JSON.parse(readFileSync(CATALOG_URL, 'utf8')));
const pool = createPool(config.database, {
  onIdleClientError: (err) => {
    logger.warn({ err }, 'idle database client lost');
  },
});
const db = createDb(pool);
const state: DrainState = { draining: false };
const pkg = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')));
const app = buildApi(config, { ...wireApi({ db, catalog, logger, state }), version: pkg.version });

const shutdown = createShutdown({
  state,
  drainMs: config.http.drainMs,
  logger,
  closeServer: () => app.close(),
  closeResources: [() => db.destroy()],
  exit: (code) => process.exit(code),
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

await app.listen({ host: config.http.host, port: config.http.port });
