// The product worker with one change: after the Nth side-effect call returns, it kills itself
// with SIGKILL before the result reaches the checkpoint, so the effect landed at the receiver
// and its step stays dispatching (REQ-086, SAD 13 test strategy). N comes from the command
// line; only this file and the drill that spawns it know about it, and no config value or env
// var of the product selects it.
import { writeSync } from 'node:fs';
import type { SideEffectClient } from '@relay/engine';
import { composeWorker } from '../../apps/worker/src/compose.js';
import { loadWorkerConfig } from '../../apps/worker/src/config.js';
import { onShutdownSignals } from '../../apps/worker/src/runner/shutdown.js';

const crashAfter = Number(process.argv[2]);
if (!Number.isInteger(crashAfter) || crashAfter < 1) {
  process.stderr.write('usage: crash-after-call-worker.ts <N>, N >= 1\n');
  process.exit(2);
}

let calls = 0;
const { logger, shutdown } = composeWorker(loadWorkerConfig(process.env), {
  wrapClient: (inner: SideEffectClient): SideEffectClient => ({
    send: async (request, signal) => {
      const response = await inner.send(request, signal);
      calls += 1;
      if (calls === crashAfter) {
        // pino writes stdout asynchronously, so this line goes out with a blocking write
        // first; anything pino still holds is lost with the kill, as in a real crash.
        try {
          writeSync(
            1,
            `${JSON.stringify({ msg: 'crashing after call', call: calls, url: request.url, key: request.idempotencyKey })}\n`,
          );
        } finally {
          // The crash is the point; a failed log write must not turn it into a retry.
          process.kill(process.pid, 'SIGKILL');
        }
        // Never hand the result back, even if the signal is slow to land.
        await new Promise<never>(() => undefined);
      }
      return response;
    },
  }),
});
onShutdownSignals(shutdown, logger);
