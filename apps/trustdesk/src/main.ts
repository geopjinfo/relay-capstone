import pg from 'pg';
import { buildApp } from './app.js';
import { createRelayAuthClient } from './clients/relay-auth-client.js';
import { createDeskController } from './controllers/desk-controller.js';
import { createGuardController } from './controllers/guard-controller.js';
import { createKbController } from './controllers/kb-controller.js';
import { createPolicyController } from './controllers/policy-controller.js';
import { createTicketController } from './controllers/ticket-controller.js';
import { createToolController } from './controllers/tool-controller.js';
import { createDeskRepository } from './repositories/desk-repository.js';
import { createKbRepository } from './repositories/kb-repository.js';
import { createPolicyRepository } from './repositories/policy-repository.js';
import { createDeskService } from './services/desk-service.js';
import { createGuardService } from './services/guard-service.js';
import { createKbService } from './services/kb-service.js';
import { createPolicyService } from './services/policy-service.js';
import { createTicketRepository } from './repositories/ticket-repository.js';
import { createToolRepository } from './repositories/tool-repository.js';
import { createAuthService } from './services/auth-service.js';
import { createTicketService } from './services/ticket-service.js';
import { createToolAuthService } from './services/tool-auth-service.js';
import { createToolService } from './services/tool-service.js';
import { ConfigError, loadTrustdeskConfig, type TrustdeskConfig } from './config.js';
import { createLogger } from './logger.js';

const VERSION = '0.0.0';

// Composition root: config -> data sources -> services -> routes.
function configOrExit(): TrustdeskConfig {
  try {
    return loadTrustdeskConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

const config = configOrExit();
const logger = createLogger(config.logLevel);
const pool = new pg.Pool({ connectionString: config.databaseUrl });
pool.on('error', (err) => {
  logger.warn({ err }, 'idle database client lost');
});
const relayAuth = createRelayAuthClient({
  ...config.relay,
  onUnavailable: (reason) => {
    logger.warn({ reason }, 'could not check a token with relay');
  },
});
const auth = createAuthService(relayAuth, {
  cacheMs: config.authCacheMs,
  maxEntries: 1_000,
  now: () => Date.now(),
});
const tickets = createTicketService(createTicketRepository(pool));
const app = buildApp({
  logger,
  version: VERSION,
  tickets: createTicketController(auth, tickets),
  kb: createKbController(
    auth,
    createKbService(createKbRepository(pool), createTicketRepository(pool)),
  ),
  policy: createPolicyController(
    auth,
    createPolicyService(createTicketRepository(pool), createPolicyRepository(pool)),
  ),
  desk: createDeskController(auth, createDeskService(createDeskRepository(pool))),
  guard: createGuardController(
    auth,
    createGuardService(createTicketRepository(pool), createKbRepository(pool)),
  ),
  tools: createToolController(
    createToolAuthService(config.toolToken),
    createToolService(createToolRepository(pool)),
  ),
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
    await app.close();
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
