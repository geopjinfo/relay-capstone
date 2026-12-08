import type { SimulateRequest } from '@relay/contract';
import {
  operationKey,
  pinnedOperationOf,
  type Catalog,
  type PinnedOperation,
  type PinnedOperationRef,
  type ValidateOptions,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import {
  DEFAULT_BUDGET,
  DEFAULT_STEP_CEILING,
  type SimulationBudget,
  type SimulationEvent,
} from '@relay/sandbox';
import { runSimulationWorker, type LiveBridge } from '../sandbox-worker.js';
import type { Result } from './result.js';

export type { SimulationEvent } from '@relay/sandbox';

/** Simulations one api process runs at once; the rest get 429 rather than queue (REQ-333). */
export const SIMULATION_CONCURRENCY = 4;
/** Of those, the ones waiting on a real model; each can hold a slot for minutes (REQ-338). */
export const LIVE_SIMULATION_CONCURRENCY = 2;
/** A live simulation's wall clock: room for a few gateway calls of up to 30 s each. */
export const LIVE_BUDGET: SimulationBudget = { ...DEFAULT_BUDGET, maxMs: 120_000 };
/** Pinned operations one simulation reads, as publish caps its own read (D-1517, D-1881). */
export const MAX_SIMULATED_OPERATIONS = 30;

export interface SandboxService {
  /** With `live`, ai steps call the real model through it (REQ-338). */
  simulate(
    req: SimulateRequest,
    log: Logger,
    live?: LiveBridge,
  ): Promise<Result<readonly SimulationEvent[]>>;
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
  readonly liveBudget?: SimulationBudget;
  /**
   * RELAY_OPENAPI_IMPORT: reads the operations call_operation steps pin, by `operationKey`, so
   * the simulation sends what a run would (G12, D-1881).
   */
  readonly operationReads?: (
    pins: readonly PinnedOperationRef[],
  ) => Promise<ReadonlyMap<string, PinnedOperation>>;
}): SandboxService {
  /** The definition's pins, to read before the thread starts: it has no database. */
  const pinsOf = (req: SimulateRequest): readonly PinnedOperationRef[] => {
    if (deps.operationReads === undefined) return [];
    const pins = new Map<string, PinnedOperationRef>();
    for (const node of req.definition.nodes) {
      const pin = pinnedOperationOf(node);
      if (pin === null) continue;
      // Past the cap a step fails as not imported, so one request can't read a whole catalog.
      if (pins.size >= MAX_SIMULATED_OPERATIONS) break;
      pins.set(operationKey(pin.integration, pin.version, pin.operation), pin);
    }
    return [...pins.values()];
  };

  const limit = deps.concurrency ?? SIMULATION_CONCURRENCY;
  let running = 0;
  let runningLive = 0;
  const busy = (n: number, kind: string) => ({
    ok: false as const,
    error: {
      code: 'rate_limited' as const,
      message: `${String(n)} ${kind} are already running; retry shortly`,
      retryAfterSeconds: 1,
    },
  });
  return {
    async simulate(req, log, live) {
      if (running >= limit) return busy(limit, 'simulations');
      if (live !== undefined && runningLive >= LIVE_SIMULATION_CONCURRENCY) {
        return busy(LIVE_SIMULATION_CONCURRENCY, 'live simulations');
      }
      running += 1;
      if (live !== undefined) runningLive += 1;
      try {
        const pins = pinsOf(req);
        // Awaited only with pins, so a plain request starts its thread on this tick.
        const operations =
          pins.length === 0 || deps.operationReads === undefined
            ? []
            : [...(await deps.operationReads(pins))];
        const result = await runSimulationWorker(
          deps.catalog,
          req,
          deps.validation ?? {},
          live === undefined ? (deps.budget ?? DEFAULT_BUDGET) : (deps.liveBudget ?? LIVE_BUDGET),
          deps.stepCeiling ?? DEFAULT_STEP_CEILING,
          (err) => {
            log.error({ err }, 'simulation stopped on an unexpected error');
          },
          deps.code === true,
          deps.omitNodeTypes ?? [],
          live ?? null,
          operations,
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
        if (live !== undefined) runningLive -= 1;
      }
    },
  };
}
