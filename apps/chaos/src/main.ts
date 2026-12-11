// The chaos controller (REQ-491): demo profile only, no Docker socket.
import { createServer } from 'node:http';
import pg from 'pg';
import { loadControllerConfig } from './config.js';
import {
  createController,
  gateOverHttp,
  leaseHoldersQuery,
  leaseOwnerQuery,
} from './controller.js';
import { orderReset } from './order-reset.js';
import {
  createVisitorRoutes,
  holdMockLatency,
  ledgerOverHttp,
  setMockLatency,
  visitorQueries,
} from './visitor.js';
import { loadShowcaseManifests, scriptFromManifests, scriptedModel } from './scripted-model.js';
import { githubCallsFromManifests, mockGithub } from './mock-github.js';
import { checkMockLedger, pgMockLedger, pruneMockLedger } from './mock-ledger.js';
import { emailRelay } from './email-outage.js';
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

// Between the worker and the mock world's email route, so a visitor can take email down alone.
const email =
  config.RELAY_DEMO_EMAIL_PORT > 0
    ? emailRelay({
        target: new URL(config.MOCK_WORLD_URL),
        host: config.CHAOS_HOST,
        port: config.RELAY_DEMO_EMAIL_PORT,
        outageMs: config.RELAY_DEMO_EMAIL_OUTAGE_MS,
        gapMs: 60_000,
        log,
      })
    : undefined;
await email?.start();

// The demo workers' model (REQ-509): the showcase templates' sample answers, nothing else. A
// template folder with no showcase step stops the controller rather than serve an empty script.
const showcases =
  config.RELAY_DEMO_MODEL_PORT > 0 || config.RELAY_DEMO_GITHUB_PORT > 0
    ? loadShowcaseManifests(config.RELAY_DEMO_TEMPLATES_DIR)
    : [];
const script = config.RELAY_DEMO_MODEL_PORT > 0 ? scriptFromManifests(showcases) : [];
if (config.RELAY_DEMO_MODEL_PORT > 0 && script.length === 0)
  throw new Error(`no showcase ai steps under ${config.RELAY_DEMO_TEMPLATES_DIR}`);
const model =
  config.RELAY_DEMO_MODEL_PORT > 0
    ? scriptedModel({ script, host: config.CHAOS_HOST, port: config.RELAY_DEMO_MODEL_PORT, log })
    : undefined;
await model?.start();

// The incident showcase's GitHub (REQ-509 part three): its samples' answers, for the token the
// demo stored as GITHUB_TOKEN. Like the model, an empty script stops the controller.
const githubCalls = config.RELAY_DEMO_GITHUB_PORT > 0 ? githubCallsFromManifests(showcases) : [];
if (config.RELAY_DEMO_GITHUB_PORT > 0 && githubCalls.length === 0)
  throw new Error(`no showcase GitHub calls under ${config.RELAY_DEMO_TEMPLATES_DIR}`);
// Its ledger and key reservations live in Postgres, so a restart repeats nothing (REQ-574). Its
// own pool: fifty repeats of one key wait on each other, not on the visitor routes' reads. On its
// own login too where the deployment gives one, a member of relay_demo_mock only (#1274).
const githubPool =
  config.RELAY_DEMO_GITHUB_PORT > 0 && config.RELAY_DEMO_GITHUB_TOKEN !== undefined
    ? new pg.Pool({
        connectionString: config.RELAY_DEMO_LEDGER_DATABASE_URL ?? config.DATABASE_URL,
        max: 4,
        statement_timeout: 5_000,
        connectionTimeoutMillis: 2_000,
      })
    : undefined;
githubPool?.on('error', (err) => {
  log.error({ err }, 'idle mock GitHub database client failed');
});
let stopPrune = (): void => undefined;
if (githubPool !== undefined) {
  await checkMockLedger(githubPool);
  const prune = (): void => {
    pruneMockLedger(githubPool, 24).then(
      (n) => {
        if (n > 0) log.info({ rows: n }, 'pruned the mock GitHub ledger');
      },
      (err: unknown) => {
        log.error({ err }, 'mock GitHub ledger prune failed');
      },
    );
  };
  prune();
  const timer = setInterval(prune, 3_600_000);
  timer.unref();
  stopPrune = () => {
    clearInterval(timer);
  };
}
const github =
  config.RELAY_DEMO_GITHUB_PORT > 0 && config.RELAY_DEMO_GITHUB_TOKEN !== undefined
    ? mockGithub({
        ...(githubPool === undefined ? {} : { ledger: pgMockLedger(githubPool) }),
        calls: githubCalls,
        authorization: `Bearer ${config.RELAY_DEMO_GITHUB_TOKEN}`,
        host: config.CHAOS_HOST,
        port: config.RELAY_DEMO_GITHUB_PORT,
        log,
      })
    : undefined;
await github?.start();

const ledger = ledgerOverHttp(config.MOCK_WORLD_URL);
// The pack's seeded orders refund once each; the demo resets them at a quiet moment (REQ-585).
const reset = config.RELAY_DEMO_ORDER_RESET
  ? orderReset({
      connect: () => pool.connect(),
      mockWorldUrl: config.MOCK_WORLD_URL,
      orderIds: ['ord_2001', 'ord_2002', 'ord_2003'],
      log,
      beforeReset: () => ledger.refresh(),
      onReset: () => {
        ledger.carryOver();
        // A reset clears the latency too.
        if (config.RELAY_DEMO_MOCK_LATENCY_MS > 0)
          void setMockLatency(config.MOCK_WORLD_URL, config.RELAY_DEMO_MOCK_LATENCY_MS, log);
      },
    })
  : undefined;
// Every 3 s: a tick is one ledger read, and the gap is how long a refunded order goes unseen.
const stopReset = reset?.every(3_000) ?? (() => undefined);

// No gate token, no kill switch: a host without a Docker socket runs the rest of the demo.
const gate =
  config.CHAOS_GATE_TOKEN === undefined
    ? undefined
    : gateOverHttp(config.CHAOS_GATE_URL, config.CHAOS_GATE_TOKEN);
if (gate === undefined) log.info('no CHAOS_GATE_TOKEN: the kill switch is off');
const leaseOwnerOf = leaseOwnerQuery(pool);
const leaseHolders = leaseHoldersQuery(pool);
const handle = createController({
  token: config.RELAY_CHAOS_TOKEN,
  leaseOwnerOf,
  ...(gate === undefined ? {} : { gate }),
  log,
  // Trial visitors reach these through the demo edge, with their own token (REQ-490).
  visitor: createVisitorRoutes({
    ...visitorQueries(pool),
    leaseOwnerOf,
    leaseHolders,
    ...(gate === undefined ? {} : { gate }),
    ledger,
    log,
    ...(reset === undefined ? {} : { ordersResetting: reset.pending }),
    ...(email === undefined ? {} : { email }),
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
    stopReset();
    email?.stop();
    void model?.stop();
    void github?.stop();
    stopPrune();
    server.close(
      () => void Promise.all([pool.end(), githubPool?.end()]).then(() => process.exit(0)),
    );
  });
