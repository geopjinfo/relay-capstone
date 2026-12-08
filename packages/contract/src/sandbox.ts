import { z } from 'zod';
import { JsonObject } from './common.js';
import { WaitEventPayload } from './waitpoints.js';
import { WorkflowDefinition } from './workflows.js';

const NodeKey = z.string().min(1).max(200);
const fixtures = <T extends z.ZodType>(value: T) =>
  z
    .record(NodeKey, value)
    .refine((r) => Object.keys(r).length <= 200, { error: 'at most 200 entries' })
    .optional();

/**
 * `POST /sandbox/simulate` (REQ-333): runs a definition on the engine's own code with fakes and
 * returns what would happen. Nothing is stored and nothing is sent anywhere.
 */
export const SimulateRequest = z.strictObject({
  definition: WorkflowDefinition,
  /** What the trigger would receive; `{}` when left out. */
  trigger: z.strictObject({ body: JsonObject }).optional(),
  /**
   * Per AI node: the answer the simulated model gives, or a first answer that isn't JSON. For an
   * agent node (REQ-286), `turns` gives each model turn's answer in order; past the list, or with
   * no fixture, the agent finishes with a result made from its output schema.
   */
  ai: fixtures(
    z.strictObject({
      answer: z.unknown().optional(),
      malformed_once: z.boolean().optional(),
      turns: z.array(z.unknown()).max(20).optional(),
    }),
  ),
  /** Per agent node, per tool name: the simulated tool's answer; 200 `{}` when left out. */
  tools: fixtures(
    z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
        z.strictObject({ status: z.int().min(100).max(599), body: z.unknown().optional() }),
      )
      .refine((r) => Object.keys(r).length <= 10, { error: 'at most 10 tools' }),
  ),
  /** Per http_request or call_operation node: the simulated upstream's answer; 200 `{}` when left out. */
  http: fixtures(
    z.strictObject({ status: z.int().min(100).max(599), body: z.unknown().optional() }),
  ),
  /** Per approval node; approve when left out. */
  approvals: fixtures(z.enum(['approve', 'reject'])),
  /**
   * Per wait_event node (REQ-284): the event arrives with this payload (a JSON object, as
   * `POST /wait-events` takes; null when left out, as a delivery without one), or it times out.
   * A node with no entry receives an empty object.
   */
  events: fixtures(
    z.union([z.strictObject({ payload: WaitEventPayload.optional() }), z.literal('timeout')]),
  ),
  /**
   * Per call_workflow node (REQ-285): how the child run ends, or `"timeout"`. `output` is the
   * child's last output when it succeeded; `error` says why it didn't. A node with no entry gets a
   * child that succeeds with `{}`. The simulator runs no child: the fixture stands for it.
   */
  children: fixtures(
    z.union([
      z.strictObject({
        status: z.enum(['succeeded', 'failed', 'cancelled', 'refused']),
        output: JsonObject.optional(),
        error: z.strictObject({ code: z.string().min(1), message: z.string() }).optional(),
      }),
      z.literal('timeout'),
    ]),
  ),
  /** Per node: an output used instead of running it (a pin). Ignored on condition, delay and approval. */
  pins: fixtures(JsonObject),
  /** Stop after this node succeeds ("test up to here"). */
  stop_after: NodeKey.optional(),
});
export type SimulateRequest = z.infer<typeof SimulateRequest>;

/** The run ends a simulation can reach; a test case's `expect.status` names one (REQ-337). */
export const SIMULATION_END_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'stopped',
  'budget_exceeded',
] as const;

/** One line of the NDJSON answer. The last line is always `type: "end"`. */
export const SimulationEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('step'),
    seq: z.int(),
    node_id: z.string(),
    node_type: z.string(),
    attempt: z.int(),
    status: z.enum(['succeeded', 'failed', 'retry', 'waiting']),
    input: z.unknown(),
    output: z.unknown().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
    next: z.string().nullable().optional(),
    pinned: z.boolean().optional(),
    sent: z.array(z.unknown()),
    ai_calls: z.array(z.unknown()).optional(),
    /** The workspace route a routed AI step would call (REQ-416); simulated, never called. */
    route: z.string().optional(),
    at_ms: z.number(),
  }),
  z.object({
    type: z.literal('approval'),
    node_id: z.string(),
    message: z.string(),
    decision: z.enum(['approve', 'reject']),
    at_ms: z.number(),
  }),
  z.object({
    type: z.literal('end'),
    status: z.enum(SIMULATION_END_STATUSES),
    node_id: z.string().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
    steps_executed: z.int(),
    at_ms: z.number(),
  }),
]);
export type SimulationEvent = z.infer<typeof SimulationEvent>;

const NodeIds = z.array(z.string().min(1).max(200)).max(500);

/**
 * What a workflow test case says the simulated run must do (REQ-337). Every key is optional;
 * a case with no `expect` passes when the run ends `succeeded` or `stopped`, as before.
 */
export const TestCaseExpect = z.strictObject({
  /** The end status the run must reach. */
  status: z.enum(SIMULATION_END_STATUSES).optional(),
  /** The node ids of the steps that succeeded, in order: which branch the run took. */
  path: NodeIds.optional(),
  /** The side-effect steps tried (succeeded or failed), in order; a GET is a read. */
  sends: NodeIds.optional(),
  /** Per node: an object its last succeeded output must contain (arrays compare whole). */
  outputs: z.record(z.string().min(1).max(200), JsonObject).optional(),
});
export type TestCaseExpect = z.infer<typeof TestCaseExpect>;
