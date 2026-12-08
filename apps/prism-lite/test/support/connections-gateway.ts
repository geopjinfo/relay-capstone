// The gateway as main.ts composes it, in its own process and logging to stdout at LOG_LEVEL,
// with one difference: the provider connection client may reach the `host:port` pairs in
// TEST_CONNECTION_ALLOW, so a test provider on loopback can stand in for a real one (REQ-427).
// It skips main.ts's showcase-key check and drain deadline.
import { composeGateway } from '../../src/compose.js';
import { loadPrismConfig } from '../../src/config.js';
import { createPrismPool } from '../../src/database.js';
import { createLogger } from '../../src/logger.js';

const config = loadPrismConfig();
const logger = createLogger(config.logLevel);
const pool = await createPrismPool(
  config.databaseUrl,
  config.providerConnections !== undefined,
  config.externalKeys,
);
pool.on('error', (err) => {
  logger.warn({ err }, 'idle database client lost');
});
const connectionAllow = (process.env['TEST_CONNECTION_ALLOW'] ?? '')
  .split(',')
  .filter((entry) => entry !== '');
const { app } = await composeGateway(config, { pool, logger, connectionAllow });
// A free port unless PRISM_PORT names one, so a drill can restart it where the worker calls.
await app.listen({
  host: '127.0.0.1',
  port: process.env['PRISM_PORT'] === undefined ? 0 : config.http.port,
});
const addr = app.server.address();
if (addr === null || typeof addr === 'string') throw new Error('no port');
logger.info(
  { url: `http://127.0.0.1:${String(addr.port)}`, logLevel: logger.level },
  'test gateway listening',
);

// SIGTERM closes the listener and flushes pino's async stdout, so a test reading the output after
// the process closed has every line it wrote.
process.once('SIGTERM', () => {
  void app
    .close()
    .then(() => pool.end())
    .finally(() => {
      logger.flush(() => process.exit(0));
    });
});
