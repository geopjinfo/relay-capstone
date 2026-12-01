import type { SimulateRequest } from '@relay/contract';
import type { Catalog } from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import {
  DEFAULT_BUDGET,
  simulate,
  type SimulationBudget,
  type SimulationEvent,
} from '../sandbox/simulator.js';
import { fail, ok, type Result } from './result.js';
import type { WorkflowService } from './workflow-service.js';

export type { SimulationEvent } from '../sandbox/simulator.js';

/** Simulations one api process runs at once; the rest get 429 rather than queue (REQ-333). */
export const SIMULATION_CONCURRENCY = 4;

export interface SandboxService {
  simulate(req: SimulateRequest, log: Logger): Promise<Result<readonly SimulationEvent[]>>;
}

export function createSandboxService(deps: {
  readonly catalog: Catalog;
  readonly workflows: Pick<WorkflowService, 'validate'>;
  readonly concurrency?: number;
  readonly budget?: SimulationBudget;
}): SandboxService {
  const limit = deps.concurrency ?? SIMULATION_CONCURRENCY;
  let running = 0;
  return {
    async simulate(req, log) {
      // Publish's own checks first: the planner assumes a definition that would publish.
      const { errors } = deps.workflows.validate(req.definition);
      const [first] = errors;
      if (first !== undefined) return fail(first.code, first.message, errors);
      const stop = req.stop_after;
      if (stop !== undefined && !req.definition.nodes.some((n) => n.id === stop)) {
        return fail('invalid_request', `stop_after names no node: ${stop.slice(0, 200)}`, [
          {
            code: 'invalid_request',
            path: 'stop_after',
            message: 'names no node of the definition',
          },
        ]);
      }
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
        const events = await simulate(
          deps.catalog,
          {
            definition: req.definition,
            triggerBody: req.trigger?.body ?? {},
            ...(req.ai === undefined ? {} : { ai: req.ai }),
            ...(req.http === undefined ? {} : { http: req.http }),
            ...(req.approvals === undefined ? {} : { approvals: req.approvals }),
            ...(req.pins === undefined ? {} : { pins: req.pins }),
            ...(req.stop_after === undefined ? {} : { stopAfter: req.stop_after }),
          },
          deps.budget ?? DEFAULT_BUDGET,
          Date.now,
          (err) => {
            log.error({ err }, 'simulation stopped on an unexpected error');
          },
        );
        const end = events.at(-1);
        // Counts only: the events carry the trigger body and outputs, which stay out of logs.
        log.info(
          {
            events: events.length,
            end_status: end?.type === 'end' ? end.status : undefined,
          },
          'workflow simulated',
        );
        return ok(events);
      } finally {
        running -= 1;
      }
    },
  };
}
