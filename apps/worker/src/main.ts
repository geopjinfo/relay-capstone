// The worker's entrypoint: config, then the object graph from compose.ts, then signals.
import { weakDatabaseCredential } from '@relay/db';
import { composeWorker } from './compose.js';
import {
  ConfigError,
  loadWorkerConfigFromProcess,
  SEED_LOOPBACK_PORT,
  type WorkerConfig,
} from './config.js';
import { createLogger } from './observability/logger.js';
import { startMetricsServer } from './observability/metrics-server.js';
import { startTracing } from './observability/tracing.js';
import { FORWARDER_IDLE_MS, startLoopbackForwarder } from './runner/loopback-forwarder.js';
import { onShutdownSignals } from './runner/shutdown.js';

function loadConfig(): WorkerConfig {
  try {
    return loadWorkerConfigFromProcess();
  } catch (err) {
    // No logger yet: one line to stderr naming the variables, then a failed start (REQ-070).
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

const config = loadConfig();

// A file a variable names (AI_RECORDINGS_FILE, AI_RECORD_TO) is checked while composing: report it
// like any other config error.
function composeOrExit(c: WorkerConfig): ReturnType<typeof composeWorker> {
  try {
    return composeWorker(c);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

// Before composeWorker starts claiming, so a seed's first localhost call finds the pipe (D-016).
if (config.loopbackTarget !== null) {
  const target = config.loopbackTarget;
  const log = createLogger(config.log).child({ component: 'loopback-forwarder' });
  const forwarder = await startLoopbackForwarder(SEED_LOOPBACK_PORT, target, {
    idleMs: Math.max(FORWARDER_IDLE_MS, config.mockWorld.timeoutMs * 2),
    onConnectionError: (err, side) => {
      log.warn({ err, side, target }, 'loopback forwarder connection failed');
    },
  }).catch((err: unknown) => {
    log.fatal({ err }, 'loopback forwarder did not start');
    process.exit(1);
  });
  // An accept error (EMFILE) is transient; the server keeps listening, so log and carry on.
  forwarder.on('error', (err) => {
    log.error({ err }, 'loopback forwarder accept failed');
  });
  // If the listener itself goes away the worker exits, so a dead pipe is visible.
  forwarder.on('close', () => {
    log.fatal('loopback forwarder closed');
    process.exit(1);
  });
  forwarder.unref();
  log.info({ target }, 'loopback forwarder on 127.0.0.1:9210');
}
// Off by default; on, the SDK loads here, before compose builds anything that is traced (SAD 12).
const tracing = startTracing({ ...config.otel, serviceName: 'relay-worker' });
const { logger, shutdown, metrics, knowledgeAvailable } = composeOrExit(config);
// /ops/flags shows the api's view; this line is the worker's, so a profile mismatch is visible.
logger.info(
  {
    profile: config.profile,
    flags: Object.fromEntries(config.flags.map((f) => [f.name, f.value])),
  },
  'worker profile and flags',
);
// A default database login on a real deploy is one guess away (REQ-276); warn, don't refuse.
const weakLogin =
  config.profile === 'production' ? weakDatabaseCredential(config.database.connectionString) : null;
if (weakLogin !== null) {
  logger.warn({ reason: weakLogin }, 'DATABASE_URL uses a default or weak login; set your own');
}
// REQ-475: the retrieve step reads the knowledge base tables, which a server without pgvector
// never got; the api refuses the same way, so a half-enabled deploy is visible at once.
if (knowledgeAvailable !== undefined && !(await knowledgeAvailable().catch(() => false))) {
  logger.error(
    'RELAY_KNOWLEDGE_BASE is on but the knowledge base tables are missing (pgvector, migration 0096)',
  );
  await shutdown.stop();
  await shutdown.close();
  process.exit(1);
}
// A metrics port clash is a failed start: drain what was claimed, then exit 1.
const metricsServer = await startMetricsServer(metrics.registry, config.metrics, logger).catch(
  async (err: unknown) => {
    logger.error({ err }, 'metrics listener failed to start');
    await shutdown.stop();
    await shutdown.close();
    process.exit(1);
  },
);
onShutdownSignals(
  {
    stop: () => shutdown.stop(),
    close: async () => {
      try {
        await Promise.all([shutdown.close(), metricsServer.close()]);
      } finally {
        // Last, so spans from the drain are flushed; bounded, and it never rejects.
        const outcome = await tracing.shutdown();
        if (outcome !== 'flushed') logger.warn({ outcome }, 'trace flush incomplete');
      }
    },
  },
  logger,
);
