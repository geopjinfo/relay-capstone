import type { SimulateRequest } from '@relay/contract';
import {
  validateDefinition,
  type Catalog,
  type PublishError,
  type ValidateOptions,
} from '@relay/engine';
import {
  DEFAULT_BUDGET,
  simulate,
  type LiveModel,
  type SimulatedCode,
  type SimulationBudget,
  type SimulationEvent,
} from './simulator.js';

/** Why a simulation request was refused before any step ran: publish's 422, or a bad stop_after. */
type RefusalCode = PublishError['code'] | 'invalid_request';
export interface SimulationRefusal {
  readonly code: RefusalCode;
  readonly message: string;
  readonly details: readonly {
    readonly code: RefusalCode;
    readonly path: string;
    readonly message: string;
  }[];
}

export interface SimulateRequestOptions {
  readonly validation: ValidateOptions;
  readonly stepCeiling: number;
  readonly budget?: SimulationBudget;
  readonly now?: () => number;
  readonly onError?: (err: unknown) => void;
  readonly onEvent?: (event: SimulationEvent) => void;
  /** With the extension catalog on: `code` steps validate and run (REQ-497). */
  readonly code?: SimulatedCode;
  /** ai steps call the real model through the caller (REQ-338); fixtures for them are ignored. */
  readonly live?: LiveModel;
}

/**
 * A `POST /sandbox/simulate` body checked as publish would and then simulated (REQ-333). The api
 * runs it in a worker thread; the CLI runs it in its own process with no server (REQ-502).
 */
export async function simulateRequest(
  catalog: Catalog,
  request: SimulateRequest,
  options: SimulateRequestOptions,
): Promise<
  | { readonly ok: true; readonly events: readonly SimulationEvent[] }
  | { readonly ok: false; readonly refusal: SimulationRefusal }
> {
  // The planner assumes a published definition, so publish's checks come first.
  // Without publish's compile check: a source that doesn't compile fails its step as `syntax`.
  const checked = validateDefinition(request.definition, catalog, {
    ...options.validation,
    extension: options.code?.extension ?? null,
  });
  if (!checked.ok) {
    const [first] = checked.errors;
    return {
      ok: false,
      refusal: { code: first.code, message: first.message, details: checked.errors },
    };
  }
  const stop = request.stop_after;
  if (stop !== undefined && !request.definition.nodes.some((node) => node.id === stop)) {
    return {
      ok: false,
      refusal: {
        code: 'invalid_request',
        message: `stop_after names no node: ${stop.slice(0, 200)}`,
        details: [
          {
            code: 'invalid_request',
            path: 'stop_after',
            message: 'names no node of the definition',
          },
        ],
      },
    };
  }
  const events = await simulate(
    catalog,
    {
      definition: request.definition,
      triggerBody: request.trigger?.body ?? {},
      stepCeiling: options.stepCeiling,
      ...(request.ai === undefined ? {} : { ai: request.ai }),
      ...(request.http === undefined ? {} : { http: request.http }),
      ...(request.approvals === undefined ? {} : { approvals: request.approvals }),
      ...(request.events === undefined ? {} : { events: request.events }),
      ...(request.children === undefined ? {} : { children: request.children }),
      ...(request.tools === undefined ? {} : { tools: request.tools }),
      ...(request.pins === undefined ? {} : { pins: request.pins }),
      ...(stop === undefined ? {} : { stopAfter: stop }),
    },
    options.budget ?? DEFAULT_BUDGET,
    options.now,
    options.onError,
    options.onEvent,
    options.code ?? null,
    options.live ?? null,
  );
  return { ok: true, events };
}
