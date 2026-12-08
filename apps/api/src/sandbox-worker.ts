import { Worker } from 'node:worker_threads';
import { ErrorBody, type SimulateRequest } from '@relay/contract';
import type {
  Catalog,
  NodeSpec,
  NodeType,
  TriggerSpec,
  TriggerType,
  ValidateOptions,
} from '@relay/engine';
import {
  budgetError,
  simulationEnd,
  type SimulationBudget,
  type SimulationEnd,
  type SimulationEvent,
} from '@relay/sandbox';
import { fail, ok, type Result, type ServiceFailure } from './services/result.js';

interface SimulationJob {
  readonly input: SimulateRequest;
  readonly validation: ValidateOptions;
  readonly budget: SimulationBudget;
  readonly stepCeiling: number;
  readonly nodes: ReadonlyMap<NodeType, NodeSpec>;
  readonly triggers: ReadonlyMap<TriggerType, TriggerSpec>;
  /** RELAY_EXT_CATALOG lists `code`: the thread loads the extension and runs code steps (REQ-497). */
  readonly code: boolean;
  /** Extension node types the api's flags leave out, such as call_workflow (REQ-285). */
  readonly omitNodeTypes: readonly string[];
}

interface RejectedRequest {
  readonly type: 'rejected_request';
  readonly error: ServiceFailure;
}

export type SimulationMessage =
  | SimulationEvent
  | RejectedRequest
  | { readonly type: 'unexpected_error'; readonly error: unknown };

export async function runSimulationWorker(
  catalog: Catalog,
  input: SimulateRequest,
  validation: ValidateOptions,
  budget: SimulationBudget,
  stepCeiling: number,
  onError: (err: unknown) => void,
  code = false,
  omitNodeTypes: readonly string[] = [],
): Promise<Result<readonly SimulationEvent[]>> {
  const deadline = performance.now() + budget.maxMs;
  const events: SimulationEvent[] = [];
  let stepsExecuted = 0;
  let clock = 0;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const workerData: SimulationJob = {
      input,
      validation,
      budget,
      stepCeiling,
      nodes: new Map(catalog.nodeTypes.map((type) => [type, catalog.node(type)])),
      triggers: new Map(catalog.triggerTypes.map((type) => [type, catalog.trigger(type)])),
      code,
      omitNodeTypes,
    };
    // Dev and Vitest execute source. The deployed API and its worker both run compiled JS.
    const source = import.meta.url.endsWith('.ts');
    const thread = new Worker(
      new URL(source ? './sandbox-worker-entry.ts' : './sandbox-worker-entry.js', import.meta.url),
      {
        workerData,
        env: {},
        // A runaway answer kills only this thread, never the API's heap.
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
        execArgv: source
          ? ['--conditions=@relay/source', '--import', import.meta.resolve('tsx')]
          : [],
      },
    );
    worker = thread;
    const end = await new Promise<SimulationEnd | RejectedRequest | undefined>(
      (resolve, reject) => {
        timer = setTimeout(
          () => {
            resolve(undefined);
          },
          Math.max(0, deadline - performance.now()),
        );
        thread.on('message', (message: SimulationMessage) => {
          if (performance.now() >= deadline) {
            resolve(undefined);
          } else if (message.type === 'unexpected_error') {
            onError(message.error);
          } else if (message.type === 'end' || message.type === 'rejected_request') {
            resolve(message);
          } else {
            if (message.type === 'step') stepsExecuted = message.seq;
            clock = message.at_ms;
            events.push(message);
          }
        });
        thread.once('error', reject);
        thread.once('messageerror', reject);
        thread.once('exit', (code) => {
          reject(new Error(`Simulation worker exited (${String(code)})`));
        });
      },
    );
    if (end?.type === 'rejected_request') {
      const { code, message, details } = ErrorBody.shape.error.parse(end.error);
      return fail(code, message, details);
    }
    events.push(
      end ??
        simulationEnd('budget_exceeded', stepsExecuted, clock, budget.maxBytes, {
          error: budgetError(budget),
        }),
    );
  } catch (err) {
    onError(err);
    events.push(
      simulationEnd('failed', stepsExecuted, clock, budget.maxBytes, {
        error: { code: 'internal_error', message: 'The simulation stopped on an unexpected error' },
      }),
    );
  } finally {
    clearTimeout(timer);
    worker?.removeAllListeners('message');
    await worker?.terminate();
  }

  return ok(events);
}
