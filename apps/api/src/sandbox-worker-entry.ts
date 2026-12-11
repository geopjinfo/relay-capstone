import { MessagePort, parentPort, workerData } from 'node:worker_threads';
import { SimulateRequest } from '@relay/contract';
import { sandboxCodeRunner } from '@relay/code-sandbox';
import {
  BRANCHES,
  OPERATION_METHODS,
  EXTENSION_CATALOG_FILE,
  EXTENSION_TYPES,
  extensionFileWithout,
  loadExtensionCatalog,
  NODE_TYPES,
  PARAM_TYPES,
  PACK_TRIGGER_TYPES,
  UpstreamError,
  type AiResponse,
  type Catalog,
} from '@relay/engine';
import { LiveModelRefusal, simulateRequest, type LiveModel } from '@relay/sandbox';
import { z } from 'zod';
import {
  SIMULATION_CODE_RUNS,
  SIMULATION_EPOCH_MS,
  cappedCodeRunner,
} from './lib/simulation-code.js';
import { LiveAnswer, type LiveCall, type SimulationMessage } from './sandbox-worker.js';

const port = parentPort;
if (port === null) throw new Error('The simulation entry point requires a worker thread');

const Param = z.object({
  name: z.string(),
  type: z.enum(PARAM_TYPES),
  required: z.boolean(),
  templatable: z.boolean(),
  enum: z.array(z.string()).nullable(),
});
const Job = z.object({
  input: SimulateRequest,
  // Every flag the api passes, or the worker validates as if it were off. Extension node types
  // are not carried: code steps come in through `code` below.
  validation: z.object({
    secrets: z.boolean().default(false),
    connections: z.boolean().default(false),
    httpRequestParams: z.boolean().default(false),
    failureRouting: z.boolean().default(false),
    aiInputGuard: z.boolean().default(false),
    agentNode: z.boolean().default(false),
    webhookDedupe: z.boolean().default(false),
    workflowUsage: z.boolean().default(false),
    schedules: z.boolean().default(false),
    priority: z.boolean().default(false),
    // A routed definition (REQ-416) simulates as it publishes; a live one calls its routes (REQ-338).
    aiRoutes: z.boolean().default(false),
    enforcedLimits: z.array(z.enum(['max_ai_tokens', 'timeout_seconds'])).default([]),
  }),
  budget: z.object({ maxEvents: z.int(), maxMs: z.int(), maxBytes: z.int() }),
  stepCeiling: z.int().min(51),
  nodes: z.map(
    z.enum(NODE_TYPES),
    z.object({
      type: z.enum(NODE_TYPES),
      sideEffect: z.boolean(),
      requiresApproval: z.boolean(),
      params: z.map(z.string(), Param),
      requiredParams: z.array(z.string()),
      templatableParams: z.array(z.string()),
      branches: z.array(z.enum(BRANCHES)),
    }),
  ),
  triggers: z.map(
    z.enum(PACK_TRIGGER_TYPES),
    z.object({
      type: z.enum(PACK_TRIGGER_TYPES),
      config: z.map(z.string(), Param),
      requiredConfig: z.array(z.string()),
    }),
  ),
  code: z.boolean().default(false),
  omitNodeTypes: z.array(z.string()).default([]),
  live: z
    .object({ port: z.instanceof(MessagePort), maxCalls: z.int().min(1) })
    .nullable()
    .default(null),
  operations: z
    .object({
      found: z.array(
        z.tuple([
          z.string(),
          z.object({
            method: z.enum(OPERATION_METHODS),
            path: z.string(),
            servers: z.array(z.string()),
            paramsCheck: z.record(z.string(), z.unknown()),
            outputCheck: z.unknown(),
          }),
        ]),
      ),
      unread: z.array(z.tuple([z.string(), z.string()])),
    })
    .default({ found: [], unread: [] }),
});

// The API sends its request with a cloneable snapshot of the pack catalog.
const {
  nodes,
  triggers,
  budget,
  stepCeiling,
  input,
  validation,
  code,
  omitNodeTypes,
  live,
  operations,
} = Job.parse(workerData);
function lookup<K, V>(specs: ReadonlyMap<K, V>, type: K): V {
  const spec = specs.get(type);
  if (spec === undefined) throw new Error(`Missing catalog spec for ${String(type)}`);
  return spec;
}
const catalog: Catalog = {
  nodeTypes: [...nodes.keys()],
  triggerTypes: [...triggers.keys()],
  node: (type) => lookup(nodes, type),
  trigger: (type) => lookup(triggers, type),
};
const post = (message: SimulationMessage) => {
  port.postMessage(message);
};
const LiveReply = z.object({ id: z.int(), answer: LiveAnswer });

/** Sends each ai call to the api over the job's port and waits for its answer (REQ-338). */
function liveModel(port: MessagePort, maxCalls: number): LiveModel {
  let next = 0;
  let unsent = 0;
  const waiting = new Map<number, (answer: LiveAnswer) => void>();
  port.on('message', (raw: unknown) => {
    const reply = LiveReply.parse(raw);
    const settle = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.answer.kind !== 'answer' && reply.answer.unsent === true) unsent += 1;
    settle?.(reply.answer);
  });
  return {
    maxCalls,
    unsentCalls: () => unsent,
    async complete(nodeId, request, signal) {
      next += 1;
      const call: LiveCall = {
        id: next,
        nodeId,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        maxTokens: request.maxTokens,
        temperature: request.temperature,
      };
      const stopped = () =>
        new UpstreamError('upstream_timeout', 'transient', 'the live model call was stopped');
      if (signal.aborted) throw stopped();
      const answer = await new Promise<LiveAnswer>((resolve, reject) => {
        const onAbort = () => {
          waiting.delete(call.id);
          reject(stopped());
        };
        waiting.set(call.id, (a) => {
          signal.removeEventListener('abort', onAbort);
          resolve(a);
        });
        signal.addEventListener('abort', onAbort, { once: true });
        port.postMessage(call);
      });
      return answerOf(answer);
    },
  };
}

function answerOf(answer: LiveAnswer): AiResponse {
  switch (answer.kind) {
    case 'answer':
      return {
        text: answer.text,
        model: answer.model,
        finishReason: answer.finishReason,
        usage: answer.usage,
      };
    case 'failed':
      throw new UpstreamError(
        answer.code,
        answer.transient ? 'transient' : 'permanent',
        answer.message,
        answer.status === undefined ? {} : { status: answer.status },
      );
    case 'refused':
      throw new LiveModelRefusal(answer.code, answer.message);
  }
}

const result = await simulateRequest(catalog, input, {
  ...(live === null ? {} : { live: liveModel(live.port, live.maxCalls) }),
  // Publish allows http_request's extra params exactly when connections are on.
  validation: { ...validation, httpRequestParams: validation.connections },
  stepCeiling,
  budget,
  now: () => performance.now(),
  onError: (error) => {
    post({ type: 'unexpected_error', error });
  },
  onEvent: post,
  // The shipped extension file, as the api and worker load it; each code step gets its own thread.
  ...(code
    ? {
        code: {
          // Less the types the api's flags leave out, so a step publish refuses never simulates.
          extension: loadExtensionCatalog(
            extensionFileWithout(EXTENSION_CATALOG_FILE, omitNodeTypes),
            {
              ...EXTENSION_TYPES,
              nodes: EXTENSION_TYPES.nodes.filter((t) => !omitNodeTypes.includes(t)),
            },
          ),
          runner: cappedCodeRunner(sandboxCodeRunner, SIMULATION_CODE_RUNS),
          runCreatedAtMs: SIMULATION_EPOCH_MS,
          operations: new Map(operations.found),
          unreadOperations: new Map(operations.unread),
        },
      }
    : {}),
});
if (!result.ok) post({ type: 'rejected_request', error: result.refusal });
