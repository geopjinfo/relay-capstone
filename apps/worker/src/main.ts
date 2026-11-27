// The worker's entrypoint: config, then the object graph from compose.ts, then signals.
import { composeWorker } from './compose.js';
import { ConfigError, loadWorkerConfigFromProcess, type WorkerConfig } from './config.js';
import { startMetricsServer } from './observability/metrics-server.js';
import { startTracing } from './observability/tracing.js';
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
// Off by default; on, the SDK loads here, before compose builds anything that is traced (SAD 12).
const tracing = startTracing({ ...config.otel, serviceName: 'relay-worker' });
const { logger, shutdown, metrics } = composeWorker(config);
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
