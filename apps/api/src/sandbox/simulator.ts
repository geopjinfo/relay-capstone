import {
  aiExecutor,
  approvalExecutor,
  conditionExecutor,
  decideRetry,
  delayExecutor,
  httpRequestExecutor,
  isNodeType,
  materializeSecrets,
  nodeSecretRefs,
  nextOf,
  notifyExecutor,
  orderActionExecutor,
  planNextStep,
  resumeApproval,
  resumeDelay,
  UpstreamError,
  classifyHttpStatus,
  type AiProvider,
  type AiRequest,
  type Catalog,
  type GateRow,
  type NodeExecutor,
  type NodeType,
  type OutboundRequest,
  type PlannedStep,
  type RetryPolicy,
  type SideEffectClient,
  type StepResult,
  type WorkflowDefinition,
} from '@relay/engine';
import { synthesize } from './synthesize.js';

/** Where simulated notify and order_action calls "go"; never resolved, never dialled. */
export const SIMULATED_WORLD_URL = 'https://mock-world.simulated';
const RUN_ID = 'sim';

/** The worker's defaults (HTTP_MAX_RETRIES 5, RETRY_BASE_MS, RETRY_CAP_MS, ENGINE_MAX_STEPS_CEILING). */
export const SIMULATED_RETRY: RetryPolicy = { maxAttempts: 6, baseMs: 2_000, capMs: 30_000 };
export const SIMULATED_STEP_CEILING = 1_000;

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
  /** Per AI node: the answer to return, or `malformed_once` to drive the repair path. */
  readonly ai?: Readonly<
    Record<string, { readonly answer?: unknown; readonly malformed_once?: boolean | undefined }>
  >;
  /** Per http_request node: the status and body the fake upstream answers with. */
  readonly http?: Readonly<Record<string, { readonly status: number; readonly body?: unknown }>>;
  /** Per approval node; approve when not given. */
  readonly approvals?: Readonly<Record<string, 'approve' | 'reject'>>;
  /** Per node: an output used in place of running it (REQ-334 pins). Ignored on branching nodes. */
  readonly pins?: Readonly<Record<string, unknown>>;
  /** End after this node's step succeeds ("test up to here"). */
  readonly stopAfter?: string;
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

type EndStatus = Extract<SimulationEvent, { type: 'end' }>['status'];

/** Records every send and answers the way the mock world does, or with the node's fixture. */
function recordingClient(
  sent: OutboundRequest[],
  fixture: { readonly status: number; readonly body?: unknown } | undefined,
  counter: { n: number },
): SideEffectClient {
  return {
    send(request) {
      sent.push(request);
      counter.n += 1;
      const ref = `sim_${String(counter.n)}`;
      if (fixture !== undefined) {
        if (fixture.status < 200 || fixture.status > 299) {
          return Promise.reject(
            new UpstreamError(
              'upstream_http',
              classifyHttpStatus(fixture.status),
              `simulated upstream answered ${String(fixture.status)}`,
              { status: fixture.status, body: fixture.body },
            ),
          );
        }
        return Promise.resolve({
          status: fixture.status,
          body: fixture.body ?? {},
          replayed: false,
        });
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
      return Promise.resolve({ status: 200, body: {}, replayed: false });
    },
  };
}

/** Answers from the node's fixture, or synthesises one from its output_schema. */
function simulatedModel(
  outputSchema: unknown,
  fixture: { readonly answer?: unknown; readonly malformed_once?: boolean | undefined } | undefined,
): AiProvider {
  let calls = 0;
  return {
    complete(request: AiRequest) {
      calls += 1;
      const text =
        fixture?.malformed_once === true && calls === 1
          ? 'Simulated reply that is not JSON, so the repair path runs.'
          : JSON.stringify(fixture?.answer ?? synthesize(outputSchema));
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

function executorFor(
  type: NodeType,
  step: PlannedStep,
  input: SimulationInput,
  sent: OutboundRequest[],
  counter: { n: number },
): NodeExecutor {
  // An http fixture answers only an http_request step, as the request documents.
  const fixture = type === 'http_request' ? own(input.http, step.node.id) : undefined;
  const client = recordingClient(sent, fixture, counter);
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
    case 'ai':
      return aiExecutor({
        provider: simulatedModel(step.input['output_schema'], own(input.ai, step.node.id)),
        model: 'simulated',
        maxTokens: 1_024,
        timeoutMs: 5_000,
      });
  }
}

/**
 * A secret reference becomes a visible mark, never a value: the simulator holds no workspace key,
 * and the builder sees which header would carry which secret. The worker resolves the same sites.
 */
export const secretMark = (name: string) => `[secret ${name}]`;
function withSecretMarks(planned: PlannedStep): PlannedStep {
  const sites = nodeSecretRefs(planned.node);
  if (sites.length === 0) return planned;
  const marks = new Map(sites.map((s) => [s.name, secretMark(s.name)]));
  return { ...planned, input: materializeSecrets(planned.input, sites, marks) };
}

/** A fixture map's own entry; a node id like `toString` must not read the prototype. */
function own<T>(map: Readonly<Record<string, T>> | undefined, id: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, id) ? map[id] : undefined;
}

/** Room push keeps for the end line: a 300-character message and a 200-character node id, in UTF-8. */
const END_RESERVE_BYTES = 2_048;

const utf8Bytes = (event: SimulationEvent) => Buffer.byteLength(JSON.stringify(event), 'utf8') + 1;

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
): Promise<SimulationEvent[]> {
  const events: SimulationEvent[] = [];
  const started = now();
  let bytes = 0;
  let clock = 0;
  let stepsExecuted = 0;
  let currentNodeId: string | null = input.definition.entry;
  let lastSensitive: number | null = null;
  let latestGate: GateRow | null = null;
  const outputs: Record<string, { readonly output: unknown }> = {};
  const counter = { n: 0 };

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
    return true;
  };
  const end = (
    status: EndStatus,
    extra: { node_id?: string; error?: { code: string; message: string } } = {},
  ): SimulationEvent[] => {
    // Kept short so the end line fits the room push leaves for it; an error can echo a template.
    const error =
      extra.error === undefined
        ? undefined
        : { code: extra.error.code, message: extra.error.message.slice(0, 300) };
    const nodeId = extra.node_id?.slice(0, 200);
    events.push({
      type: 'end',
      status,
      ...(nodeId === undefined ? {} : { node_id: nodeId }),
      ...(error === undefined ? {} : { error }),
      steps_executed: stepsExecuted,
      at_ms: clock,
    });
    return events;
  };
  const overBudget = () =>
    end('budget_exceeded', {
      error: {
        code: 'budget_exceeded',
        message: `The simulation stopped at its limit of ${String(budget.maxEvents)} events, ${String(budget.maxMs)} ms or ${String(budget.maxBytes)} bytes`,
      },
    });

  try {
    for (;;) {
      // The fakes resolve at once, so without this a simulation would hold the event loop for its
      // whole run: other requests would wait, and the concurrency limit could never see two.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (now() - started > budget.maxMs) return overBudget();
      const outcome = planNextStep({
        runId: RUN_ID,
        definition: input.definition,
        catalog,
        stepsExecuted,
        currentNodeId,
        openStep: null,
        scope: { trigger: { body: input.triggerBody }, nodes: { ...outputs } },
        latestGate,
        stepCeiling: SIMULATED_STEP_CEILING,
        lastSensitiveStepSeq: lastSensitive,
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
      if (planned.spec.requiresApproval && planned.result === undefined) {
        lastSensitive = planned.stepSeq;
      }

      let result: StepResult;
      let attempt = 1;
      let sent: OutboundRequest[];
      let extra: { readonly ai_calls?: readonly unknown[]; readonly pinned?: boolean };
      for (;;) {
        sent = [];
        const pin = own(input.pins, node.id);
        const pinned =
          pin !== undefined && planned.result === undefined && !BRANCHING.has(node.type);
        if (planned.result !== undefined) result = planned.result;
        else if (pinned) result = { kind: 'succeeded', output: pin, next: nextOf(planned) };
        else if (isNodeType(node.type)) {
          result = await executorFor(node.type, planned, input, sent, counter).execute(
            withSecretMarks(planned),
            {
              attempt,
              signal: AbortSignal.timeout(budget.maxMs),
            },
          );
        } else {
          return end('failed', { error: { code: 'internal_error', message: node.type } });
        }
        const attempts =
          result.kind === 'succeeded' || result.kind === 'failed' ? result.attempts : undefined;
        const aiCalls = attempts?.filter((a) => a.kind === 'ai_call') ?? [];
        extra = {
          ...(aiCalls.length > 0 ? { ai_calls: aiCalls } : {}),
          ...(pinned ? { pinned: true } : {}),
        };
        if (result.kind !== 'failed') break;
        const decision = decideRetry(result, attempt, SIMULATED_RETRY);
        const error = { code: result.error.code, message: result.error.message };
        const failedEvent: SimulationEvent = {
          type: 'step',
          seq: planned.stepSeq,
          node_id: node.id,
          node_type: node.type,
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
          node_type: node.type,
          attempt,
          status: 'waiting',
          input: planned.input,
          sent,
          at_ms: clock,
        };
        if (!push(waiting)) return overBudget();
        clock += result.delayMs;
        result = resumeDelay(planned);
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
        node_type: node.type,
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
      currentNodeId = result.next;
      if (input.stopAfter === node.id) return end('stopped', { node_id: node.id });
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
