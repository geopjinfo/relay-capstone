import { parentPort, workerData } from 'node:worker_threads';
import { SimulateRequest } from '@relay/contract';
import {
  BRANCHES,
  NODE_TYPES,
  PARAM_TYPES,
  PACK_TRIGGER_TYPES,
  validateDefinition,
  type Catalog,
} from '@relay/engine';
import { z } from 'zod';
import type { SimulationMessage } from './sandbox-worker.js';
import { simulate } from './sandbox/simulator.js';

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
  validation: z.object({
    secrets: z.boolean().default(false),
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
});

// The API sends its request with a cloneable snapshot of the pack catalog.
const { nodes, triggers, budget, stepCeiling, input, validation } = Job.parse(workerData);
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
// The planner assumes a published definition. Compilation and the rest of the publish
// checks share the worker's deadline.
const checked = validateDefinition(input.definition, catalog, validation);
const stop = input.stop_after;
if (!checked.ok) {
  const [first] = checked.errors;
  post({
    type: 'rejected_request',
    error: { code: first.code, message: first.message, details: checked.errors },
  });
} else if (stop !== undefined && !input.definition.nodes.some((node) => node.id === stop)) {
  post({
    type: 'rejected_request',
    error: {
      code: 'invalid_request',
      message: `stop_after names no node: ${stop.slice(0, 200)}`,
      details: [
        { code: 'invalid_request', path: 'stop_after', message: 'names no node of the definition' },
      ],
    },
  });
} else {
  await simulate(
    catalog,
    {
      definition: input.definition,
      triggerBody: input.trigger?.body ?? {},
      stepCeiling,
      ...(input.ai === undefined ? {} : { ai: input.ai }),
      ...(input.http === undefined ? {} : { http: input.http }),
      ...(input.approvals === undefined ? {} : { approvals: input.approvals }),
      ...(input.pins === undefined ? {} : { pins: input.pins }),
      ...(stop === undefined ? {} : { stopAfter: stop }),
    },
    budget,
    () => performance.now(),
    (error) => {
      post({ type: 'unexpected_error', error });
    },
    post,
  );
}
