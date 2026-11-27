import { buildApi } from './app.js';
import { ConfigError, loadApiConfigFromProcess, type ApiConfig } from './config.js';
import { createLogger } from './observability/logger.js';

// Composition root (CODING_STANDARDS §10). The pool, services and routes join with their tasks.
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
const app = buildApi(config, { logger, platformRoutes: [], publicRoutes: [] });
await app.listen({ host: config.http.host, port: config.http.port });
