import {
  aiExecutor,
  agentExecutor,
  agentToolExecutor,
  AGENT_TOOL_STEP,
  approvalExecutor,
  callOperationExecutor,
  CheckCache,
  conditionExecutor,
  decideRetry,
  delayExecutor,
  httpRequestExecutor,
  isNodeType,
  materializeConnections,
  materializeSecrets,
  nodeConnectionRefs,
  nodeSecretRefs,
  operationKey,
  nextOf,
  notifyExecutor,
  orderActionExecutor,
  planNextStep,
  resumeApproval,
  resumeDelay,
  resumeCallWorkflow,
  resumeWaitEvent,
  runCallWorkflow,
  runWaitEvent,
  UpstreamError,
  classifyHttpStatus,
  codeExecutor,
  createMatchInputExecutor,
  sendEmailExecutor,
  type AiProvider,
  type CodeRunner,
  type EmailTransport,
  type ExtensionCatalog,
  type AiRequest,
  type AiResponse,
  type Catalog,
  type GateRow,
  type NodeExecutor,
  type NodeType,
  type OutboundRequest,
  type OutboundResponse,
  type PinnedOperation,
  type PlannedStep,
  type RetryPolicy,
  type StepHistoryEntry,
  type SideEffectClient,
  type StepErrorCode,
  type StepResult,
  type WorkflowDefinition,
} from '@relay/engine';
import { synthesize } from './synthesize.js';

/** Where simulated notify and order_action calls "go"; never resolved, never dialled. */
export const SIMULATED_WORLD_URL = 'https://mock-world.simulated';
const SEED_WORLD_URL = 'http://localhost:9210';
// The seed totals in pack/scripts/mock_world.py.
const SEED_ORDER_TOTALS = new Map([
  ['ord_2001', 89],
  ['ord_2002', 45.5],
  ['ord_2003', 210],
]);
const RUN_ID = 'sim';
// A received event's timestamp: a fixed start plus simulated time, so an answer repeats exactly.
const SIMULATED_EPOCH_MS = Date.UTC(2026, 0, 1);

/** The worker's default retry policy (HTTP_MAX_RETRIES 5, RETRY_BASE_MS, RETRY_CAP_MS). */
export const SIMULATED_RETRY: RetryPolicy = { maxAttempts: 6, baseMs: 2_000, capMs: 30_000 };
export const DEFAULT_STEP_CEILING = 1_000;

export interface SimulationBudget {
  readonly maxEvents: number;
  readonly maxMs: number;
  readonly maxBytes: number;
}
export const DEFAULT_BUDGET: SimulationBudget = {
  maxEvents: 500,
  maxMs: 5_000,
  maxBytes: 256 * 1_024,
};

export interface SimulationInput {
  readonly definition: WorkflowDefinition;
  readonly triggerBody: Readonly<Record<string, unknown>>;
  readonly stepCeiling?: number;
  /** Per AI node: the answer to return, or `malformed_once` to drive the repair path. */
  readonly ai?: Readonly<
    Record<
      string,
      {
        readonly answer?: unknown;
        readonly malformed_once?: boolean | undefined;
        /** An agent node's answers, one per model turn (REQ-286). */
        readonly turns?: readonly unknown[] | undefined;
      }
    >
  >;
  /** Per agent node, per tool: the simulated tool's status and body; 200 `{}` when not given. */
  readonly tools?: Readonly<
    Record<string, Readonly<Record<string, { readonly status: number; readonly body?: unknown }>>>
  >;
  /** Per http_request node: the status and body the fake upstream answers with. */
  readonly http?: Readonly<Record<string, { readonly status: number; readonly body?: unknown }>>;
  /** Per approval node; approve when not given. */
  readonly approvals?: Readonly<Record<string, 'approve' | 'reject'>>;
  /**
   * Per wait_event node: the event's payload (null when the entry has none, as a delivery without
   * one), or a timeout; a node with no entry receives `{}`.
   */
  readonly events?: Readonly<Record<string, { readonly payload?: unknown } | 'timeout'>>;
  /**
   * Per call_workflow node: how the called run ends, or a timeout; a node with no entry gets a
   * child that succeeds with `{}` (REQ-285). The simulator never runs the called workflow.
   */
  readonly children?: Readonly<Record<string, SimulatedChild | 'timeout'>>;
  /** Per node: an output used in place of running it (REQ-334 pins). Ignored on branching nodes. */
  readonly pins?: Readonly<Record<string, unknown>>;
  /** End after this node's step succeeds ("test up to here"). */
  readonly stopAfter?: string;
}

export interface SimulatedChild {
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'refused';
  readonly output?: unknown;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

/** The payload the child-run router would deliver for a fixture; run ids are simulated. */
function childResult(seq: number, child: SimulatedChild | undefined): Record<string, unknown> {
  const status = child?.status ?? 'succeeded';
  const ended = status === 'succeeded';
  return {
    run_id: status === 'refused' ? null : `sim_child_${String(seq)}`,
    status,
    output: ended ? (child?.output ?? {}) : null,
    // The router sends no error for a child that succeeded, whatever the fixture says.
    error: ended
      ? null
      : (child?.error ?? { code: `child_${status}`, message: `the called run ended ${status}` }),
  };
}

/** With the extension catalog on, how a `code` step runs (REQ-497): the real sandbox, as in the worker. */
export interface SimulatedCode {
  readonly extension: ExtensionCatalog;
  readonly runner: CodeRunner;
  /** A seeded step's clock, standing in for the run's created_at. */
  readonly runCreatedAtMs: number;
  /**
   * The operations call_operation steps pin, by `operationKey`, as the api read them (G12, D-1881).
   * A pin missing here fails its step as not imported, as the worker's read would.
   */
  readonly operations?: ReadonlyMap<string, PinnedOperation>;
  /** Pins the api didn't read, with why: past its cap, or the database failed. */
  readonly unreadOperations?: ReadonlyMap<string, string>;
}

export type SimulationEvent =
  | {
      readonly type: 'step';
      readonly seq: number;
      readonly node_id: string;
      readonly node_type: string;
      readonly attempt: number;
      readonly status: 'succeeded' | 'failed' | 'retry' | 'waiting';
      readonly input: unknown;
      readonly output?: unknown;
      readonly error?: { readonly code: string; readonly message: string };
      readonly next?: string | null;
      readonly pinned?: boolean;
      /** What the step would have sent, exactly as built; secret references stay references. */
      readonly sent: readonly OutboundRequest[];
      readonly ai_calls?: readonly unknown[];
      /** The route a routed AI step would call (REQ-416). */
      readonly route?: string;
      readonly at_ms: number;
    }
  | {
      readonly type: 'approval';
      readonly node_id: string;
      readonly message: string;
      readonly decision: 'approve' | 'reject';
      readonly at_ms: number;
    }
  | {
      readonly type: 'end';
      readonly status: 'succeeded' | 'failed' | 'cancelled' | 'stopped' | 'budget_exceeded';
      readonly node_id?: string;
      readonly error?: { readonly code: string; readonly message: string };
      readonly steps_executed: number;
      readonly at_ms: number;
    };

export type SimulationEnd = Extract<SimulationEvent, { type: 'end' }>;
type EndStatus = SimulationEnd['status'];
type EndDetails = Pick<SimulationEnd, 'node_id' | 'error'>;

function httpResponse(status: number, body: unknown): Promise<OutboundResponse> {
  if (status < 200 || status > 299) {
    return Promise.reject(
      new UpstreamError(
        'upstream_http',
        classifyHttpStatus(status),
        `simulated upstream answered ${String(status)}`,
        { status, body },
      ),
    );
  }
  return Promise.resolve({ status, body: body === undefined ? {} : body, replayed: false });
}

function orderActionResponse(
  request: OutboundRequest,
  ref: string,
  refundedOrders: Set<string>,
): Promise<OutboundResponse> {
  const path = request.url.slice(SIMULATED_WORLD_URL.length);
  const orderId = path.split('/')[2] ?? '';
  const total = SEED_ORDER_TOTALS.get(orderId);
  const fail = (status: number, message: string) => httpResponse(status, { error: { message } });
  if (total === undefined) return fail(404, `Unknown order ${orderId}`);
  if (path.endsWith('/replacement')) {
    return httpResponse(201, {
      status: 'replacement_created',
      reference_id: ref,
      order_id: orderId,
    });
  }
  if (refundedOrders.has(orderId)) return fail(409, `Order ${orderId} is already refunded`);
  const body = request.body;
  const amount =
    typeof body === 'object' && body !== null && 'amount_usd' in body ? body.amount_usd : total;
  if (typeof amount !== 'number' || amount <= 0) {
    return fail(400, 'amount_usd must be a positive number');
  }
  if (amount > total) {
    return fail(400, `Refund of $${String(amount)} exceeds order total $${String(total)}`);
  }
  refundedOrders.add(orderId);
  return httpResponse(200, { status: 'refunded', reference_id: ref, amount_usd: amount });
}

/** Records every send and answers the way the mock world does, or with the node's fixture. */
function recordingClient(
  sent: OutboundRequest[],
  fixture: { readonly status: number; readonly body?: unknown } | undefined,
  world: { sends: number; refundedOrders: Set<string> },
  type: NodeType,
): SideEffectClient {
  return {
    send(request) {
      sent.push(request);
      world.sends += 1;
      const ref = `sim_${String(world.sends)}`;
      if (fixture !== undefined) {
        return httpResponse(fixture.status, fixture.body);
      }
      if (type === 'order_action') {
        return orderActionResponse(request, ref, world.refundedOrders);
      }
      if (request.url.startsWith(`${SIMULATED_WORLD_URL}/orders/`)) {
        return Promise.resolve({
          status: 200,
          body: { status: 'accepted', reference_id: ref },
          replayed: false,
        });
      }
      if (request.url.startsWith(SIMULATED_WORLD_URL)) {
        return Promise.resolve({
          status: 200,
          body: { delivered: true, notification_id: ref },
          replayed: false,
        });
      }
      // These are the literal mock-world URLs used by the shipped workflows.
      if (request.method === 'GET' && request.url === `${SEED_WORLD_URL}/orders/ord_2001`) {
        return httpResponse(200, {
          order_id: 'ord_2001',
          status: world.refundedOrders.has('ord_2001') ? 'refunded' : 'processing',
          amount_usd: SEED_ORDER_TOTALS.get('ord_2001'),
          customer_email: 'maya@example.com',
          item: 'Wireless earbuds',
        });
      }
      if (request.method === 'POST' && request.url === `${SEED_WORLD_URL}/shipments`) {
        const body = request.body;
        const orderId =
          typeof body === 'object' && body !== null && 'order_id' in body
            ? body.order_id
            : undefined;
        if (typeof orderId !== 'string' || orderId === '') {
          return httpResponse(400, { error: { message: "Missing field 'order_id'" } });
        }
        if (!SEED_ORDER_TOTALS.has(orderId)) {
          return httpResponse(404, { error: { message: `Unknown order ${orderId}` } });
        }
        return httpResponse(201, {
          shipment_id: `shp_${world.sends.toString(16).padStart(10, '0')}`,
          order_id: orderId,
          status: 'created',
        });
      }
      return httpResponse(200, {});
    },
  };
}

/**
 * The simulated client with a request's `success_statuses` applied as the real client does
 * (REQ-572): a listed status answers, and anything not listed, a 2xx included, fails.
 */
function honouringStatuses(inner: SideEffectClient): SideEffectClient {
  return {
    async send(request, signal) {
      const listed = request.successStatuses;
      if (listed === undefined) return inner.send(request, signal);
      let response: OutboundResponse;
      try {
        response = await inner.send(request, signal);
      } catch (err) {
        if (
          err instanceof UpstreamError &&
          err.code === 'upstream_http' &&
          err.status !== undefined &&
          listed.includes(err.status)
        )
          return { status: err.status, body: err.body ?? {}, replayed: false };
        throw err;
      }
      if (listed.includes(response.status)) return response;
      throw new UpstreamError(
        'upstream_http',
        classifyHttpStatus(response.status),
        `simulated upstream answered ${String(response.status)}`,
        { status: response.status, body: response.body },
      );
    },
  };
}

/** Answers from the node's fixture, or synthesises one from its output_schema. */
function simulatedModel(
  fixture: { readonly answer?: unknown; readonly malformed_once?: boolean | undefined } | undefined,
): AiProvider {
  let calls = 0;
  return {
    complete(request: AiRequest) {
      calls += 1;
      const text =
        fixture?.malformed_once === true && calls === 1
          ? 'Simulated reply that is not JSON, so the repair path runs.'
          : JSON.stringify(
              fixture?.answer === undefined ? synthesize(request.outputSchema) : fixture.answer,
            );
      const prompt = request.messages.reduce((n, m) => n + m.content.length, 0);
      return Promise.resolve({
        text,
        usage: { prompt: Math.ceil(prompt / 4), completion: Math.ceil(text.length / 4) },
        model: 'simulated',
        finishReason: 'stop',
      });
    },
  };
}

/**
 * The real model for a simulation's ai steps (REQ-338). The caller picks the step's route and
 * sends the call; every other step stays simulated.
 */
export interface LiveModel {
  complete(nodeId: string, request: AiRequest, signal: AbortSignal): Promise<AiResponse>;
  /** Model calls one simulation may make, repairs and retries included. */
  readonly maxCalls: number;
  /** Calls answered without reaching the model, which the cap doesn't count (D-1853). */
  readonly unsentCalls?: () => number;
}

/** Thrown by a LiveModel when the call can't be made at all; the step fails with its code. */
export class LiveModelRefusal extends Error {
  override readonly name = 'LiveModelRefusal';
  constructor(
    readonly code: StepErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// A step's first call and its one repair: a step starts only when both still fit the cap.
const CALLS_PER_STEP = 2;
const LIVE_TIMEOUT_MS = 35_000;

function liveAiExecutor(live: LiveModel): NodeExecutor {
  let calls = 0;
  let nodeId = '';
  const executor = aiExecutor({
    provider: {
      complete(request, signal) {
        calls += 1;
        return live.complete(nodeId, request, signal);
      },
    },
    model: 'route',
    maxTokens: 1_024,
    timeoutMs: LIVE_TIMEOUT_MS,
  });
  return {
    type: 'ai',
    async execute(step, context) {
      const used = calls - (live.unsentCalls?.() ?? 0);
      if (used + CALLS_PER_STEP > live.maxCalls) {
        return {
          kind: 'failed',
          class: 'permanent',
          error: {
            code: 'ai_budget_exceeded',
            message: `the simulation has used ${String(used)} of its ${String(live.maxCalls)} live model calls`,
          },
        };
      }
      nodeId = step.node.id;
      try {
        return await executor.execute(step, context);
      } catch (err) {
        if (!(err instanceof LiveModelRefusal)) throw err;
        return {
          kind: 'failed',
          class: 'permanent',
          error: { code: err.code, message: err.message },
        };
      }
    },
  };
}

function simulatedAiExecutor(fixtures: SimulationInput['ai']): NodeExecutor {
  let model: AiProvider;
  const executor = aiExecutor({
    provider: { complete: (request, signal) => model.complete(request, signal) },
    model: 'simulated',
    maxTokens: 1_024,
    timeoutMs: 5_000,
  });
  return {
    type: 'ai',
    execute(step, context) {
      // Execution is sequential. Each visit starts a fresh repair script and shares the cache.
      model = simulatedModel(own(fixtures, step.node.id));
      return executor.execute(step, context);
    },
  };
}

/** The agent's model turns, each answered from its fixture's `turns`, else by finishing. */
function simulatedAgentExecutor(fixtures: SimulationInput['ai']): NodeExecutor {
  let model: AiProvider;
  const executor = agentExecutor({
    provider: { complete: (request, signal) => model.complete(request, signal) },
    model: 'simulated',
    maxTokens: 1_024,
    timeoutMs: 5_000,
  });
  return {
    type: 'agent',
    execute(step, context) {
      const turns = own(fixtures, step.node.id)?.turns;
      const turn = step.agentTurn?.turn ?? 1;
      // Past its fixtures, an agent finishes with a result made from its output schema.
      const schema = step.input['output_schema'];
      const answer =
        turns !== undefined && turn <= turns.length
          ? turns[turn - 1]
          : { action: 'finish', result: synthesize(schema) };
      model = simulatedModel({ answer });
      return executor.execute(step, context);
    },
  };
}

/** An agent's tool call, sent through the http executor to its fixture (REQ-286). */
function simulatedToolExecutor(
  step: PlannedStep,
  input: SimulationInput,
  sent: OutboundRequest[],
  world: { sends: number; refundedOrders: Set<string> },
): NodeExecutor {
  const tool = step.input['tool'];
  const byTool = own(input.tools, step.node.id);
  const fixture = typeof tool === 'string' ? own(byTool, tool) : undefined;
  const client = honouringStatuses(recordingClient(sent, fixture, world, 'http_request'));
  return agentToolExecutor(httpRequestExecutor({ client }));
}

function executorFor(
  type: Exclude<NodeType, 'ai'>,
  step: PlannedStep,
  input: SimulationInput,
  sent: OutboundRequest[],
  world: { sends: number; refundedOrders: Set<string> },
): NodeExecutor {
  // An http fixture answers only an http_request step, as the request documents.
  const fixture = type === 'http_request' ? own(input.http, step.node.id) : undefined;
  const client = honouringStatuses(recordingClient(sent, fixture, world, type));
  switch (type) {
    case 'http_request':
      return httpRequestExecutor({ client });
    case 'notify':
      return notifyExecutor({ client, mockWorldUrl: SIMULATED_WORLD_URL });
    case 'order_action':
      return orderActionExecutor({ client, mockWorldUrl: SIMULATED_WORLD_URL });
    case 'condition':
      return conditionExecutor;
    case 'delay':
      return delayExecutor;
    case 'approval':
      return approvalExecutor;
  }
}

/**
 * Records each attachment the worker would fetch as an outbound GET and answers with no bytes,
 * so the builder sees which URLs would be read and nothing is fetched (REQ-463).
 */
function simulatedAttachmentClient(sent: { current: OutboundRequest[] }): SideEffectClient {
  return {
    send(request) {
      sent.current.push(request);
      return Promise.resolve({ status: 200, body: new Uint8Array(0), replayed: false });
    },
  };
}

/** The workspace a simulated call_operation step reads its pin in; the api already scoped it. */
const SIMULATED_WORKSPACE = 'ws_simulated';

/** The sender a simulated email shows; a worker uses its own RELAY_EMAIL_FROM. */
export const SIMULATED_EMAIL_FROM = 'relay@simulated.invalid';

/** Records each would-send as an outbound request on the step, and sends nothing (REQ-626). */
function simulatedEmailTransport(
  sent: { current: OutboundRequest[] },
  world: { sends: number },
): EmailTransport {
  return {
    name: 'simulated',
    send(message, options) {
      sent.current.push({
        method: 'POST',
        url: `${SIMULATED_WORLD_URL}/email`,
        // The credential arrives as its secret mark, so the builder sees which key would go. None
        // is fine: an SMTP server that takes no login needs none (REQ-627).
        headers:
          options.credential === null ? {} : { authorization: `Bearer ${options.credential}` },
        body: {
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html === undefined ? {} : { html: message.html }),
          ...(message.attachments === undefined
            ? {}
            : {
                attachments: message.attachments.map((a) => ({
                  filename: a.filename,
                  bytes: a.content.byteLength,
                })),
              }),
          ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
        },
        idempotencyKey: options.idempotencyKey,
      });
      world.sends += 1;
      return Promise.resolve({
        messageId: `sim_${String(world.sends)}`,
        status: 200,
        replayed: false,
      });
    },
  };
}

/**
 * A secret reference becomes a visible mark, never a value: the simulator holds no workspace key,
 * and the builder sees which header would carry which secret. The worker resolves the same sites.
 */
export const secretMark = (name: string): string => `[secret ${name}]`;
/** What a connection's header shows in a simulation: which connection, never its credential. */
export const connectionMark = (name: string): string => `[connection ${name}]`;

function withSecretMarks(planned: PlannedStep): PlannedStep {
  const sites = nodeSecretRefs(planned.node);
  const refs = nodeConnectionRefs(planned.node);
  if (sites.length === 0 && refs.length === 0) return planned;
  const marks = new Map(sites.map((s) => [s.name, secretMark(s.name)]));
  const secrets =
    sites.length === 0 ? planned.input : materializeSecrets(planned.input, sites, marks);
  if (refs.length === 0) return { ...planned, input: secrets };
  // Marked like a secret, so the step's request shows which connection its header would carry.
  const headers = new Map(refs.map((r) => [r.header, connectionMark(r.name)]));
  // A header spelled like one a connection fills is refused by validation, as at publish.
  return { ...planned, input: materializeConnections(secrets, refs, headers) };
}

/** A fixture map's own entry; a node id like `toString` must not read the prototype. */
function own<T>(map: Readonly<Record<string, T>> | undefined, id: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, id) ? map[id] : undefined;
}

/** Room kept for the end line, including its newline and JSON escapes. */
const END_RESERVE_BYTES = 2_048;

const utf8Bytes = (event: SimulationEvent) => Buffer.byteLength(JSON.stringify(event), 'utf8') + 1;

export function budgetError(budget: SimulationBudget): NonNullable<SimulationEnd['error']> {
  return {
    code: 'budget_exceeded',
    message: `The simulation stopped at its limit of ${String(budget.maxEvents)} events, ${String(budget.maxMs)} ms or ${String(budget.maxBytes)} bytes`,
  };
}

export function simulationEnd(
  status: EndStatus,
  stepsExecuted: number,
  clock: number,
  maxBytes: number,
  { node_id: nodeId, error }: EndDetails = {},
): SimulationEnd {
  const limit = Math.min(END_RESERVE_BYTES, maxBytes);
  const base = { type: 'end' as const, status, steps_executed: stepsExecuted, at_ms: clock };
  const node = nodeId === undefined ? {} : { node_id: nodeId.slice(0, 200) };
  const message = error?.message.slice(0, 300) ?? '';
  const withMessage = (text: string) => ({
    ...base,
    ...node,
    ...(error === undefined ? {} : { error: { code: error.code, message: text } }),
  });

  const full = withMessage(message);
  if (utf8Bytes(full) <= limit) return full;
  if (utf8Bytes(withMessage('')) <= limit) {
    let low = 0;
    let high = message.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (utf8Bytes(withMessage(message.slice(0, mid))) <= limit) low = mid;
      else high = mid - 1;
    }
    return withMessage(message.slice(0, low));
  }

  // A smaller injected budget may have room for only the error code or the base event.
  if (error === undefined) return base;
  const withCode = { ...base, error: { code: error.code, message: '' } };
  return utf8Bytes(withCode) <= limit ? withCode : base;
}

const BRANCHING: ReadonlySet<string> = new Set(['condition', 'approval', 'delay']);

/**
 * Runs a definition the way the worker would (REQ-333, ADR-0004), on fakes: the engine's own
 * planner, template resolver, executors, Ajv repair and gate, with a recording client, a model that
 * answers from output_schema, a virtual clock and in-memory approvals. No row, no network call.
 * Retries use the worker's default policy on the virtual clock.
 */
export async function simulate(
  catalog: Catalog,
  input: SimulationInput,
  budget: SimulationBudget = DEFAULT_BUDGET,
  now: () => number = Date.now,
  /** Told about an unexpected error, so the caller can log it; the answer still ends cleanly. */
  onError: (err: unknown) => void = () => undefined,
  onEvent: (event: SimulationEvent) => void = () => undefined,
  code: SimulatedCode | null = null,
  /** ai steps call the real model instead of their fixtures (REQ-338). */
  live: LiveModel | null = null,
): Promise<SimulationEvent[]> {
  const events: SimulationEvent[] = [];
  const started = now();
  let bytes = 0;
  let clock = 0;
  let stepsExecuted = 0;
  let currentNodeId: string | null = input.definition.entry;
  let lastSensitive: number | null = null;
  let latestGate: GateRow | null = null;
  // An agent's loop is planned from its succeeded rows, and a tool call from its own approval.
  const history: StepHistoryEntry[] = [];
  let toolApproval: GateRow | null = null;
  // A guarded ai step's approval, bound to its step like the worker's guard read (REQ-499).
  let guardApproval: GateRow | null = null;
  const outputs: Record<string, { readonly output: unknown }> = {};
  const world = { sends: 0, refundedOrders: new Set<string>() };
  const ai = live === null ? simulatedAiExecutor(input.ai) : liveAiExecutor(live);
  const codeStep = code === null ? null : codeExecutor({ runner: code.runner });
  // Pure and side-effect free, so the simulator runs routing for real, as the worker does (REQ-623).
  const matchInput =
    code?.extension.nodeTypes.includes('match_input') === true ? createMatchInputExecutor() : null;
  const agentTurns =
    code?.extension.nodeTypes.includes('agent') === true ? simulatedAgentExecutor(input.ai) : null;
  // The simulator plays the event's sender from the request's fixtures (REQ-284).
  const waitEvents = code?.extension.nodeTypes.includes('wait_event') === true;
  // The called run is played from the `children` fixtures, never run (REQ-285).
  const callWorkflow = code?.extension.nodeTypes.includes('call_workflow') === true;
  // An email is a side effect, so the simulator records the would-send and sends nothing (REQ-626).
  const emailSent: { current: OutboundRequest[] } = { current: [] };
  // The operation the api read for the pin, sent to the step's http fixture (G12, D-1881).
  const callOperation = code?.extension.nodeTypes.includes('call_operation') === true;
  const operations = code?.operations ?? new Map<string, PinnedOperation>();
  const unreadOperations = code?.unreadOperations ?? new Map<string, string>();
  // Two checks per pin the api reads, so a loop over them never recompiles one.
  const operationChecks = new CheckCache(64);
  const sendEmail =
    code?.extension.nodeTypes.includes('send_email') === true
      ? sendEmailExecutor({
          transport: simulatedEmailTransport(emailSent, world),
          from: SIMULATED_EMAIL_FROM,
          attachmentClient: simulatedAttachmentClient(emailSent),
        })
      : null;

  // Leaves room for the end event, so a budget stop always says why.
  const push = (event: SimulationEvent): boolean => {
    const size = utf8Bytes(event);
    if (
      events.length + 2 > budget.maxEvents ||
      bytes + size > budget.maxBytes - END_RESERVE_BYTES ||
      now() - started > budget.maxMs
    ) {
      return false;
    }
    events.push(event);
    bytes += size;
    onEvent(event);
    return true;
  };
  const end = (status: EndStatus, extra?: EndDetails): SimulationEvent[] => {
    const event = simulationEnd(status, stepsExecuted, clock, budget.maxBytes, extra);
    events.push(event);
    onEvent(event);
    return events;
  };
  const overBudget = () => end('budget_exceeded', { error: budgetError(budget) });

  try {
    for (;;) {
      if (now() - started >= budget.maxMs) return overBudget();
      const outcome = planNextStep({
        runId: RUN_ID,
        definition: input.definition,
        catalog,
        extension: code?.extension ?? null,
        stepsExecuted,
        currentNodeId,
        openStep: null,
        scope: { trigger: { body: input.triggerBody }, nodes: { ...outputs } },
        latestGate,
        stepCeiling: input.stepCeiling ?? DEFAULT_STEP_CEILING,
        lastSensitiveStepSeq: lastSensitive,
        history,
        toolApproval,
        guardApproval,
      });
      if (outcome.kind === 'finished') return end('succeeded');
      if (outcome.kind === 'cap_exceeded') {
        return end('failed', { node_id: outcome.nodeId, error: outcome.error });
      }
      if (outcome.kind !== 'step') {
        // No open row exists here, so the planner can't resume or find a mismatch.
        return end('failed', { error: { code: 'internal_error', message: outcome.kind } });
      }
      const planned = outcome.planned;
      const node = planned.node;
      stepsExecuted = planned.stepSeq;
      const pin = own(input.pins, node.id);
      const refused = planned.result;
      const pinned =
        pin !== undefined &&
        !BRANCHING.has(node.type) &&
        (refused === undefined ||
          (refused.kind === 'failed' && refused.error.code === 'template_unresolved'));
      if (planned.spec.requiresApproval && (refused === undefined || pinned)) {
        lastSensitive = planned.stepSeq;
      }

      let result: StepResult;
      let attempt = 1;
      let sent: OutboundRequest[];
      let extra: {
        readonly ai_calls?: readonly unknown[];
        readonly pinned?: boolean;
        readonly route?: string;
      };
      for (;;) {
        sent = [];
        if (pinned) result = { kind: 'succeeded', output: pin, next: nextOf(planned) };
        else if (refused !== undefined) result = refused;
        else if (planned.nodeType === 'agent' && agentTurns !== null) {
          result = await agentTurns.execute(planned, {
            attempt,
            signal: AbortSignal.timeout(budget.maxMs),
          });
        } else if (planned.nodeType === AGENT_TOOL_STEP && agentTurns !== null) {
          result = await simulatedToolExecutor(planned, input, sent, world).execute(
            withSecretMarks(planned),
            { attempt, signal: AbortSignal.timeout(budget.maxMs) },
          );
        } else if (isNodeType(node.type)) {
          const executor =
            node.type === 'ai' ? ai : executorFor(node.type, planned, input, sent, world);
          result = await executor.execute(withSecretMarks(planned), {
            attempt,
            signal: AbortSignal.timeout(budget.maxMs),
          });
        } else if (node.type === 'code' && codeStep !== null && code !== null) {
          // No secrets or outbound calls: a code step's input goes to the sandbox as resolved.
          result = await codeStep.execute(planned, {
            attempt,
            signal: AbortSignal.timeout(budget.maxMs),
            runCreatedAtMs: code.runCreatedAtMs,
          });
        } else if (node.type === 'match_input' && matchInput !== null) {
          result = await matchInput.execute(planned, {
            attempt,
            signal: AbortSignal.timeout(budget.maxMs),
          });
        } else if (node.type === 'wait_event' && waitEvents) {
          result = runWaitEvent(planned);
        } else if (node.type === 'call_workflow' && callWorkflow) {
          result = runCallWorkflow(planned);
        } else if (node.type === 'call_operation' && callOperation) {
          const fixture = own(input.http, node.id);
          const client = honouringStatuses(recordingClient(sent, fixture, world, 'http_request'));
          result = await callOperationExecutor({
            client,
            checks: operationChecks,
            operations: {
              get: (ref) => {
                const key = operationKey(ref.integration, ref.version, ref.operation);
                const reason = unreadOperations.get(key);
                // The executor words a thrown read as "could not be read: <reason>".
                if (reason !== undefined) return Promise.reject(new Error(reason));
                return Promise.resolve(operations.get(key) ?? null);
              },
            },
          }).execute(withSecretMarks(planned), {
            attempt,
            signal: AbortSignal.timeout(budget.maxMs),
            workspaceId: SIMULATED_WORKSPACE,
          });
        } else if (node.type === 'send_email' && sendEmail !== null) {
          emailSent.current = sent;
          result = await sendEmail.execute(withSecretMarks(planned), {
            attempt,
            signal: AbortSignal.timeout(budget.maxMs),
          });
        } else {
          return end('failed', { error: { code: 'internal_error', message: node.type } });
        }
        const attempts =
          result.kind === 'succeeded' || result.kind === 'failed' ? result.attempts : undefined;
        const aiCalls = attempts?.filter((a) => a.kind === 'ai_call') ?? [];
        // A routed step would call its route; the simulation answers in its place (REQ-416).
        const route = node.type === 'ai' ? own(input.definition.ai_routes, node.id) : undefined;
        extra = {
          ...(aiCalls.length > 0 ? { ai_calls: aiCalls } : {}),
          ...(route === undefined ? {} : { route }),
          ...(pinned ? { pinned: true } : {}),
        };
        if (result.kind !== 'failed') break;
        const decision = decideRetry(result, attempt, SIMULATED_RETRY);
        const error = { code: result.error.code, message: result.error.message };
        const failedEvent: SimulationEvent = {
          type: 'step',
          seq: planned.stepSeq,
          node_id: node.id,
          node_type: planned.nodeType,
          attempt,
          status: decision.kind === 'give_up' ? 'failed' : 'retry',
          input: planned.input,
          error,
          sent,
          ...extra,
          at_ms: clock,
        };
        if (!push(failedEvent)) return overBudget();
        if (decision.kind === 'give_up') return end('failed', { node_id: node.id, error });
        clock += decision.baseDelayMs;
        attempt = decision.nextAttempt;
      }

      if (result.kind === 'wait_until') {
        const waiting: SimulationEvent = {
          type: 'step',
          seq: planned.stepSeq,
          node_id: node.id,
          node_type: planned.nodeType,
          attempt,
          status: 'waiting',
          input: planned.input,
          sent,
          at_ms: clock,
        };
        if (!push(waiting)) return overBudget();
        clock += result.delayMs;
        result = resumeDelay(planned);
      } else if (result.kind === 'wait_event') {
        const waiting: SimulationEvent = {
          type: 'step',
          seq: planned.stepSeq,
          node_id: node.id,
          node_type: planned.nodeType,
          attempt,
          status: 'waiting',
          input: planned.input,
          sent,
          at_ms: clock,
        };
        if (!push(waiting)) return overBudget();
        const { event, key } = result;
        const child = planned.nodeType === 'call_workflow' ? own(input.children, node.id) : null;
        const fixture = child === null ? own(input.events, node.id) : undefined;
        if (child === 'timeout') {
          clock += result.timeoutMs;
          result = resumeCallWorkflow(planned, { status: 'timed_out', event, key });
        } else if (child !== null) {
          result = resumeCallWorkflow(planned, {
            status: 'received',
            event,
            key,
            payload: childResult(planned.stepSeq, child),
            receivedAt: new Date(SIMULATED_EPOCH_MS + clock),
          });
        } else if (fixture === 'timeout') {
          clock += result.timeoutMs;
          result = resumeWaitEvent(planned, { status: 'timed_out', event, key });
        } else {
          // The simulated sender answers at once, so a received event costs no simulated time.
          const payload = fixture === undefined ? {} : (fixture.payload ?? null);
          result = resumeWaitEvent(planned, {
            status: 'received',
            event,
            key,
            payload,
            receivedAt: new Date(SIMULATED_EPOCH_MS + clock),
          });
        }
        if (result.kind === 'failed') {
          const error = { code: result.error.code, message: result.error.message };
          const failed: SimulationEvent = {
            type: 'step',
            seq: planned.stepSeq,
            node_id: node.id,
            node_type: planned.nodeType,
            attempt,
            status: 'failed',
            input: planned.input,
            error,
            sent,
            at_ms: clock,
          };
          if (!push(failed)) return overBudget();
          return end('failed', { node_id: node.id, error });
        }
      } else if (result.kind === 'wait_approval' && planned.nodeType === 'ai') {
        // The input guard parked it before the model saw anything; approved, the step is planned
        // again with the approval and goes on to call the model under the same step.
        const decision = own(input.approvals, node.id) ?? 'approve';
        const asked: SimulationEvent = {
          type: 'approval',
          node_id: node.id,
          message: result.message,
          decision,
          at_ms: clock,
        };
        if (!push(asked)) return overBudget();
        if (decision === 'reject') {
          return end('cancelled', {
            node_id: node.id,
            error: { code: 'approval_rejected', message: `Approval "${node.id}" was rejected` },
          });
        }
        guardApproval = {
          approvalId: `sim_guard_${String(planned.stepSeq)}`,
          runId: RUN_ID,
          nodeId: node.id,
          stepSeq: planned.stepSeq,
          status: 'approved',
        };
        stepsExecuted = planned.stepSeq - 1;
        continue;
      } else if (result.kind === 'wait_approval' && planned.nodeType === AGENT_TOOL_STEP) {
        // A tool call's approval binds to its own row; approved, the same call is planned again.
        const decision = own(input.approvals, node.id) ?? 'approve';
        const asked: SimulationEvent = {
          type: 'approval',
          node_id: node.id,
          message: result.message,
          decision,
          at_ms: clock,
        };
        if (!push(asked)) return overBudget();
        if (decision === 'reject') {
          return end('cancelled', {
            node_id: node.id,
            error: { code: 'approval_rejected', message: `Approval "${node.id}" was rejected` },
          });
        }
        toolApproval = {
          approvalId: `sim_gate_${String(planned.stepSeq)}`,
          runId: RUN_ID,
          nodeId: node.id,
          stepSeq: planned.stepSeq,
          status: 'approved',
        };
        stepsExecuted = planned.stepSeq - 1;
        continue;
      } else if (result.kind === 'wait_approval') {
        const decision = own(input.approvals, node.id) ?? 'approve';
        const asked: SimulationEvent = {
          type: 'approval',
          node_id: node.id,
          message: result.message,
          decision,
          at_ms: clock,
        };
        if (!push(asked)) return overBudget();
        if (decision === 'reject') {
          return end('cancelled', {
            node_id: node.id,
            error: { code: 'approval_rejected', message: `Approval "${node.id}" was rejected` },
          });
        }
        latestGate = {
          approvalId: `sim_gate_${String(planned.stepSeq)}`,
          runId: RUN_ID,
          nodeId: node.id,
          stepSeq: planned.stepSeq,
          status: 'approved',
        };
        result = resumeApproval(planned, latestGate, { decidedBy: 'simulation' });
      }
      if (result.kind !== 'succeeded') {
        return end('failed', { error: { code: 'internal_error', message: result.kind } });
      }
      const done: SimulationEvent = {
        type: 'step',
        seq: planned.stepSeq,
        node_id: node.id,
        node_type: planned.nodeType,
        attempt,
        status: 'succeeded',
        input: planned.input,
        output: result.output,
        next: result.next,
        sent,
        ...extra,
        at_ms: clock,
      };
      if (!push(done)) return overBudget();
      outputs[node.id] = { output: result.output };
      history.push({
        stepSeq: planned.stepSeq,
        nodeId: node.id,
        nodeType: planned.nodeType,
        output: result.output,
      });
      toolApproval = null;
      guardApproval = null;
      currentNodeId = result.next;
      // An agent stays on its node until its last turn, so "up to here" means the whole loop.
      if (input.stopAfter === node.id && result.next !== node.id) {
        return end('stopped', { node_id: node.id });
      }
    }
  } catch (err) {
    // A thrown error still ends the answer with its end line, naming only the error's kind; the
    // message could echo the caller's definition at any length.
    onError(err);
    const kind = err instanceof Error ? err.name : 'unknown';
    return end('failed', {
      error: { code: 'internal_error', message: `The simulation stopped on an unexpected ${kind}` },
    });
  }
}
