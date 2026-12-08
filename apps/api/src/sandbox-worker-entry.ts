import { parentPort, workerData } from 'node:worker_threads';
import { SimulateRequest } from '@relay/contract';
import { sandboxCodeRunner } from '@relay/code-sandbox';
import {
  BRANCHES,
  EXTENSION_CATALOG_FILE,
  EXTENSION_TYPES,
  extensionFileWithout,
  loadExtensionCatalog,
  NODE_TYPES,
  PARAM_TYPES,
  PACK_TRIGGER_TYPES,
  type Catalog,
} from '@relay/engine';
import { simulateRequest } from '@relay/sandbox';
import { z } from 'zod';
import type { SimulationMessage } from './sandbox-worker.js';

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
});

// The API sends its request with a cloneable snapshot of the pack catalog.
const { nodes, triggers, budget, stepCeiling, input, validation, code, omitNodeTypes } =
  Job.parse(workerData);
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
const result = await simulateRequest(catalog, input, {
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
          runner: sandboxCodeRunner,
          runCreatedAtMs: Date.now(),
        },
      }
    : {}),
});
if (!result.ok) post({ type: 'rejected_request', error: result.refusal });
