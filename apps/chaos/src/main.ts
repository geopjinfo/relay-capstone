// The chaos controller (REQ-491): demo profile only, no Docker socket.
import { createServer } from 'node:http';
import pg from 'pg';
import { loadControllerConfig } from './config.js';
import { createController, gateOverHttp, leaseOwnerQuery } from './controller.js';
import { createVisitorRoutes, holdMockLatency, ledgerOverHttp, visitorQueries } from './visitor.js';
import { createLogger } from './logger.js';

const config = loadControllerConfig();
const log = createLogger('relay-chaos', config.LOG_LEVEL);
// Reads one column of one row; a small pool and a short statement timeout are plenty.
const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 2,
  statement_timeout: 2_000,
  connectionTimeoutMillis: 2_000,
});
pool.on('error', (err) => {
  log.error({ err }, 'idle database client failed');
});

const gate = gateOverHttp(config.CHAOS_GATE_URL, config.CHAOS_GATE_TOKEN);
const leaseOwnerOf = leaseOwnerQuery(pool);
const handle = createController({
  token: config.RELAY_CHAOS_TOKEN,
  leaseOwnerOf,
  gate,
  log,
  // Trial visitors reach these through the demo edge, with their own token (REQ-490).
  visitor: createVisitorRoutes({
    ...visitorQueries(pool),
    leaseOwnerOf,
    gate,
    ledger: ledgerOverHttp(config.MOCK_WORLD_URL),
    log,
  }),
});
const stopLatency =
  config.RELAY_DEMO_MOCK_LATENCY_MS > 0
    ? holdMockLatency(config.MOCK_WORLD_URL, config.RELAY_DEMO_MOCK_LATENCY_MS, log)
    : () => undefined;
const server = createServer((req, res) => void handle(req, res));
server.listen(config.CHAOS_PORT, config.CHAOS_HOST, () => {
  log.info({ port: config.CHAOS_PORT }, 'chaos controller listening');
});
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => {
    stopLatency();
    server.close(() => void pool.end().then(() => process.exit(0)));
  });
