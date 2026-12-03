import { parentPort, workerData } from 'node:worker_threads';
import { SimulateRequest } from '@relay/contract';
import { BRANCHES, NODE_TYPES, PARAM_TYPES, TRIGGER_TYPES, type Catalog } from '@relay/engine';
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
  budget: z.object({ maxEvents: z.int(), maxMs: z.int(), maxBytes: z.int() }),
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
    z.enum(TRIGGER_TYPES),
    z.object({
      type: z.enum(TRIGGER_TYPES),
      config: z.map(z.string(), Param),
      requiredConfig: z.array(z.string()),
    }),
  ),
});

// The API sends its request with a cloneable snapshot of the pack catalog.
const { nodes, triggers, budget, input } = Job.parse(workerData);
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
await simulate(
  catalog,
  {
    definition: input.definition,
    triggerBody: input.trigger?.body ?? {},
    ...(input.ai === undefined ? {} : { ai: input.ai }),
    ...(input.http === undefined ? {} : { http: input.http }),
    ...(input.approvals === undefined ? {} : { approvals: input.approvals }),
    ...(input.pins === undefined ? {} : { pins: input.pins }),
    ...(input.stop_after === undefined ? {} : { stopAfter: input.stop_after }),
  },
  budget,
  () => performance.now(),
  (error) => {
    post({ type: 'unexpected_error', error });
  },
  post,
);
