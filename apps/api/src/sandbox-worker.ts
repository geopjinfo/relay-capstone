import { Worker } from 'node:worker_threads';
import type { SimulateRequest } from '@relay/contract';
import type { Catalog, NodeSpec, NodeType, TriggerSpec, TriggerType } from '@relay/engine';
import {
  budgetError,
  simulationEnd,
  type SimulationBudget,
  type SimulationEnd,
  type SimulationEvent,
} from './sandbox/simulator.js';

interface SimulationJob {
  readonly input: SimulateRequest;
  readonly budget: SimulationBudget;
  readonly nodes: ReadonlyMap<NodeType, NodeSpec>;
  readonly triggers: ReadonlyMap<TriggerType, TriggerSpec>;
}

export type SimulationMessage =
  SimulationEvent | { readonly type: 'unexpected_error'; readonly error: unknown };

export async function runSimulationWorker(
  catalog: Catalog,
  input: SimulateRequest,
  budget: SimulationBudget,
  onError: (err: unknown) => void,
): Promise<readonly SimulationEvent[]> {
  const deadline = performance.now() + budget.maxMs;
  const events: SimulationEvent[] = [];
  let stepsExecuted = 0;
  let clock = 0;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const workerData: SimulationJob = {
      input,
      budget,
      nodes: new Map(catalog.nodeTypes.map((type) => [type, catalog.node(type)])),
      triggers: new Map(catalog.triggerTypes.map((type) => [type, catalog.trigger(type)])),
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
    const end = await new Promise<SimulationEnd | undefined>((resolve, reject) => {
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
        } else if (message.type === 'end') {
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
    });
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

  return events;
}
