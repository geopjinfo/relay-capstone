// The worker's entrypoint: config, then the object graph from compose.ts, then signals.
import { composeWorker } from './compose.js';
import { ConfigError, loadWorkerConfigFromProcess, type WorkerConfig } from './config.js';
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

const { logger, shutdown } = composeWorker(loadConfig());
onShutdownSignals(shutdown, logger);
