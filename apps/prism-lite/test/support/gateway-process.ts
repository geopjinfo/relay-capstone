// Prism-lite's gateway as its own process, so a drill can kill -9 it mid-call (REQ-570). It is
// the product's gateway service and chat route over the given database, with answer replay on and
// one upstream (`alpha`); it skips main.ts's role checks, which want the provisioned login.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import { buildApp } from '../../src/app.js';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { createCacheRepository } from '../../src/repositories/cache-repository.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import { createGatewayService } from '../../src/services/gateway-service.js';

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is required`);
  return value;
};

const pool = new pg.Pool({ connectionString: env('DATABASE_URL'), max: 10 });
pool.on('error', () => undefined);
const log = pino({ level: 'silent' });
const gateway = createGatewayService(
  {
    attemptTimeoutMs: 10_000,
    minAttemptMs: 100,
    defaultMaxTokens: 256,
    holdGraceMs: 30_000,
    answerReplay: true,
  },
  {
    keys: createKeyRepository(pool),
    cache: createCacheRepository(pool),
    meter: createMeterRepository(pool),
    upstream: createUpstreamClient({
      baseUrls: { alpha: env('UPSTREAM_URL'), beta: env('UPSTREAM_URL') },
      apiKey: 'mock-key',
      maxResponseBytes: 1_048_576,
    }),
    requests: createRequestRepository(pool),
    log,
    newId: randomUUID,
    now: () => performance.now(),
  },
);
const app = buildApp({ logger: log, chat: createChatController(gateway) });
await app.listen({ host: '127.0.0.1', port: Number(process.env['PORT'] ?? '0') });
const addr = app.server.address();
if (addr === null || typeof addr === 'string') throw new Error('no port');
process.stdout.write(
  `${JSON.stringify({ msg: 'gateway listening', url: `http://127.0.0.1:${String(addr.port)}` })}\n`,
);
