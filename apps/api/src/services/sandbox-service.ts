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
import {
  runSimulationWorker,
  type LiveBridge,
  type SimulatedOperations,
} from '../sandbox-worker.js';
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
/** Versions are a Postgres integer. */
const MAX_STORED_VERSION = 2_147_483_647;
const NO_OPERATIONS: SimulatedOperations = { found: [], unread: [] };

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
  ) => Promise<ReadonlyMap<string, PinnedOperation> | null>;
}): SandboxService {
  /**
   * The definition's pins, read before the thread starts since it has no database. A pin that
   * can't be read goes in with its reason, so its step says why instead of "not imported".
   */
  const operationsFor = async (req: SimulateRequest): Promise<SimulatedOperations> => {
    const reads = deps.operationReads;
    if (reads === undefined) return NO_OPERATIONS;
    const pins = new Map<string, PinnedOperationRef>();
    const unread = new Map<string, string>();
    for (const node of req.definition.nodes) {
      const pin = pinnedOperationOf(node);
      if (pin === null) continue;
      const key = operationKey(pin.integration, pin.version, pin.operation);
      // No stored version can be this high, and reading it would fail the others' transaction.
      if (pin.version > MAX_STORED_VERSION || pins.has(key)) continue;
      // Bounded, so one request can't read a whole catalog.
      if (pins.size >= MAX_SIMULATED_OPERATIONS) {
        unread.set(
          key,
          `a simulation reads at most ${String(MAX_SIMULATED_OPERATIONS)} pinned operations`,
        );
      } else pins.set(key, pin);
    }
    if (pins.size === 0) return { found: [], unread: [...unread] };
    const found = await reads([...pins.values()]);
    if (found === null) {
      for (const key of pins.keys()) unread.set(key, 'the import could not be read; try again');
      return { found: [], unread: [...unread] };
    }
    return { found: [...found], unread: [...unread] };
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
        // Awaited only with reads wired, so a plain request starts its thread on this tick.
        const operations =
          deps.operationReads === undefined ? NO_OPERATIONS : await operationsFor(req);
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
