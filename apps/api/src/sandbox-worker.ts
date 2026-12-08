import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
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
import { z } from 'zod';
import { fail, ok, type Result, type ServiceFailure } from './services/result.js';

/** One ai step's model call, as the simulation thread asks the api for it (REQ-338). */
export const LiveCall = z.strictObject({
  id: z.int().min(1),
  nodeId: z.string().min(1).max(200),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(['system', 'user', 'assistant']),
        content: z.string(),
      }),
    )
    .min(1),
  maxTokens: z.int().min(1),
  temperature: z.number().min(0).max(2),
});
export type LiveCall = z.infer<typeof LiveCall>;

/** What the api answers a live call with; the thread turns it into the engine's result. */
export const LiveAnswer = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('answer'),
    text: z.string(),
    model: z.string(),
    finishReason: z.string(),
    usage: z.strictObject({ prompt: z.int().min(0), completion: z.int().min(0) }),
  }),
  z.strictObject({
    kind: z.literal('failed'),
    code: z.enum(['upstream_http', 'upstream_network']),
    transient: z.boolean(),
    status: z.int().optional(),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal('refused'),
    code: z.enum(['ai_run_key_missing', 'invalid_request', 'ai_budget_exceeded']),
    message: z.string(),
  }),
]);
export type LiveAnswer = z.infer<typeof LiveAnswer>;

/** The real model for a simulation's ai steps, answered on the api's own thread (REQ-338). */
export interface LiveBridge {
  readonly maxCalls: number;
  complete(call: LiveCall): Promise<LiveAnswer>;
}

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
  /** The thread's end of the live model channel, for a live simulation only (REQ-338). */
  readonly live: { readonly port: MessagePort; readonly maxCalls: number } | null;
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
  live: LiveBridge | null = null,
): Promise<Result<readonly SimulationEvent[]>> {
  const deadline = performance.now() + budget.maxMs;
  const events: SimulationEvent[] = [];
  let stepsExecuted = 0;
  let clock = 0;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The thread has no network and no env: its model calls cross here, and the cap is kept here
  // too, so a thread that miscounts still can't spend more.
  const channel = live === null ? null : new MessageChannel();
  if (channel !== null && live !== null) {
    let calls = 0;
    let malformedLogged = false;
    channel.port1.on('message', (raw: unknown) => {
      const parsed = LiveCall.safeParse(raw);
      if (!parsed.success) {
        // Answered all the same, so the step fails now instead of waiting out its deadline.
        const id = z.object({ id: z.int() }).safeParse(raw);
        if (id.success) {
          channel.port1.postMessage({
            id: id.data.id,
            answer: { kind: 'refused', code: 'invalid_request', message: 'malformed live call' },
          });
        }
        if (!malformedLogged)
          onError(new Error('the simulation thread sent a malformed live call'));
        malformedLogged = true;
        return;
      }
      const call = parsed.data;
      calls += 1;
      const answer: Promise<LiveAnswer> =
        calls > live.maxCalls
          ? Promise.resolve({
              kind: 'refused',
              code: 'ai_budget_exceeded',
              message: `the simulation has used its ${String(live.maxCalls)} live model calls`,
            })
          : live.complete(call).catch((err: unknown) => {
              onError(err);
              return {
                kind: 'failed',
                code: 'upstream_network',
                transient: true,
                message: 'the AI gateway could not be reached',
              };
            });
      void answer.then((a) => {
        channel.port1.postMessage({ id: call.id, answer: a });
      });
    });
  }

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
      live:
        channel === null || live === null ? null : { port: channel.port2, maxCalls: live.maxCalls },
    };
    // Dev and Vitest execute source. The deployed API and its worker both run compiled JS.
    const source = import.meta.url.endsWith('.ts');
    const thread = new Worker(
      new URL(source ? './sandbox-worker-entry.ts' : './sandbox-worker-entry.js', import.meta.url),
      {
        workerData,
        transferList: channel === null ? [] : [channel.port2],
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
    channel?.port1.close();
    await worker?.terminate();
  }

  return ok(events);
}
