import type { SimulateRequest } from '@relay/contract';
import type { Catalog, ValidateOptions } from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import {
  DEFAULT_BUDGET,
  DEFAULT_STEP_CEILING,
  type SimulationBudget,
  type SimulationEvent,
} from '@relay/sandbox';
import { runSimulationWorker } from '../sandbox-worker.js';
import type { Result } from './result.js';

export type { SimulationEvent } from '@relay/sandbox';

/** Simulations one api process runs at once; the rest get 429 rather than queue (REQ-333). */
export const SIMULATION_CONCURRENCY = 4;

export interface SandboxService {
  simulate(req: SimulateRequest, log: Logger): Promise<Result<readonly SimulationEvent[]>>;
}

export function createSandboxService(deps: {
  readonly catalog: Catalog;
  readonly stepCeiling?: number;
  readonly validation?: ValidateOptions;
  readonly concurrency?: number;
  readonly budget?: SimulationBudget;
  /** The extension lists `code`: simulations run code steps in the sandbox (REQ-497). */
  readonly code?: boolean;
  /** Extension node types left out by flags; the thread loads the extension without them. */
  readonly omitNodeTypes?: readonly string[];
}): SandboxService {
  const limit = deps.concurrency ?? SIMULATION_CONCURRENCY;
  let running = 0;
  return {
    async simulate(req, log) {
      if (running >= limit) {
        return {
          ok: false,
          error: {
            code: 'rate_limited',
            message: `${String(limit)} simulations are already running; retry shortly`,
            retryAfterSeconds: 1,
          },
        };
      }
      running += 1;
      try {
        const result = await runSimulationWorker(
          deps.catalog,
          req,
          deps.validation ?? {},
          deps.budget ?? DEFAULT_BUDGET,
          deps.stepCeiling ?? DEFAULT_STEP_CEILING,
          (err) => {
            log.error({ err }, 'simulation stopped on an unexpected error');
          },
          deps.code === true,
          deps.omitNodeTypes ?? [],
        );
        if (!result.ok) return result;
        const events = result.value;
        const end = events.at(-1);
        // Counts only: the events carry the trigger body and outputs, which stay out of logs.
        log.info(
          {
            events: events.length,
            end_status: end?.type === 'end' ? end.status : undefined,
          },
          'workflow simulated',
        );
        return result;
      } finally {
        running -= 1;
      }
    },
  };
}
