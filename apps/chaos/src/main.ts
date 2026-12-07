// The chaos controller (REQ-491): demo profile only, no Docker socket.
import { createServer } from 'node:http';
import pg from 'pg';
import { loadControllerConfig } from './config.js';
import { createController, gateOverHttp } from './controller.js';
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

async function leaseOwnerOf(runId: string): Promise<string | null> {
  const { rows } = await pool.query<{ lease_owner: string | null }>(
    "SELECT lease_owner FROM jobs WHERE run_id = $1 AND state = 'leased'",
    [runId],
  );
  return rows[0]?.lease_owner ?? null;
}

const handle = createController({
  token: config.RELAY_CHAOS_TOKEN,
  leaseOwnerOf,
  gate: gateOverHttp(config.CHAOS_GATE_URL, config.CHAOS_GATE_TOKEN),
  log,
});
const server = createServer((req, res) => void handle(req, res));
server.listen(config.CHAOS_PORT, config.CHAOS_HOST, () => {
  log.info({ port: config.CHAOS_PORT }, 'chaos controller listening');
});
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => server.close(() => void pool.end().then(() => process.exit(0))));
