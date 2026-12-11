import type { CodeRunner } from '@relay/engine';

/**
 * The run start a simulation's `clock: seeded` code steps read. A fixed instant, so the same
 * simulation gives the same output every time (#309).
 */
export const SIMULATION_EPOCH_MS = Date.UTC(2000, 0, 1);

/**
 * Each code step starts its own guest thread, and a looping workflow could start one per visit
 * inside the time budget. Publish compiles at most this many sources (MAX_CODE_CHECKS, pinned
 * equal by a test without importing the service into the sandbox thread), so a simulation runs
 * at most this many code steps (#309).
 */
export const SIMULATION_CODE_RUNS = 25;

/** `runner`, refusing every run after the first `max` with a step failure. */
export function cappedCodeRunner(runner: CodeRunner, max: number): CodeRunner {
  let runs = 0;
  return {
    run: (request) => {
      runs += 1;
      if (runs > max)
        return Promise.resolve({
          ok: false,
          reason: 'simulation_code_cap',
          message: `a simulation runs at most ${String(max)} code steps`,
          stack: null,
        });
      return runner.run(request);
    },
  };
}
