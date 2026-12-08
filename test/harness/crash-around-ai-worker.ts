// The product worker with one change: it kills itself with SIGKILL around its Nth AI call, so the
// step never reaches its checkpoint (REQ-570 drills). `after` kills once the Nth answer came back;
// `before` kills just before the Nth call is sent. Only this file and the drill that spawns it
// know about it; no config value or env var of the product selects it.
import { writeSync } from 'node:fs';
import type { AiProvider } from '@relay/engine';
import { composeWorker } from '../../apps/worker/src/compose.js';
import { loadWorkerConfig } from '../../apps/worker/src/config.js';
import { onShutdownSignals } from '../../apps/worker/src/runner/shutdown.js';

const crashAt = Number(process.argv[2]);
const when = process.argv[3];
if (!Number.isInteger(crashAt) || crashAt < 1 || (when !== 'after' && when !== 'before')) {
  process.stderr.write('usage: crash-around-ai-worker.ts <N> after|before, N >= 1\n');
  process.exit(2);
}

function crash(fields: Readonly<Record<string, unknown>>): Promise<never> {
  // pino writes asynchronously, so this line goes out with a blocking write first.
  try {
    writeSync(1, `${JSON.stringify({ msg: 'crashing around ai call', ...fields })}\n`);
  } finally {
    process.kill(process.pid, 'SIGKILL');
  }
  // Never hand anything back, even if the signal is slow to land.
  return new Promise<never>(() => undefined);
}

let calls = 0;
const { logger, shutdown } = composeWorker(loadWorkerConfig(process.env), {
  wrapAi: (inner: AiProvider): AiProvider => ({
    complete: async (request, signal) => {
      calls += 1;
      const fields = { call: calls, when, key: request.stepKey, phase: request.callPhase };
      if (calls === crashAt && when === 'before') return crash(fields);
      const response = await inner.complete(request, signal);
      if (calls === crashAt) return crash(fields);
      return response;
    },
  }),
});
onShutdownSignals(shutdown, logger);
