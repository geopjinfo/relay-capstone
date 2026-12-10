import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  AGENT_RESULT_PROMPT_CHARS,
  agentExecutor,
  agentLoopState,
  agentToolExecutor,
  type StepHistoryEntry,
} from '../../../src/executors/agent.js';
import type { NodeExecutor } from '../../../src/executors/executor.js';
import type { GateRow } from '../../../src/gate/gate.js';
import {
  planNextStep,
  type OpenStep,
  type PlanOutcome,
  type PlannedStep,
} from '../../../src/planner/plan-next-step.js';
import type { AiProvider, AiRequest, AiResponse } from '../../../src/ports/ai-provider.js';
import type { StepResult } from '../../../src/types.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const packRaw = readPackJson('node_catalog.json');
const on = loadCatalogs(packRaw, { extension: true });
const off = loadCatalogs(packRaw, { extension: false });
const ctx = { attempt: 1, signal: new AbortController().signal };
const RUN = 'run_agent';

const resultSchema = {
  type: 'object',
  properties: { decision: { type: 'string', enum: ['refund', 'deny'] } },
  required: ['decision'],
  additionalProperties: false,
};
const tools = {
  lookup_order: {
    description: 'Reads an order by id.',
    input_schema: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    request: { method: 'GET', url: 'http://localhost:9210/orders' },
  },
  refund: {
    description: 'Refunds an order.',
    input_schema: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    request: { method: 'POST', url: 'http://localhost:9210/refunds' },
  },
};

function definition(params: Record<string, unknown> = {}, extra: object = {}): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_agent',
    name: 'Agent',
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 20 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Decide on {{trigger.body.order_id}}',
          output_schema: resultSchema,
          tools,
          ...params,
        },
        next: 'after',
      },
      { id: 'after', type: 'delay', params: { seconds: 0 }, next: null },
    ],
    ...extra,
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function errorsOf(def: WorkflowDefinition, agentNode = true): string[][] {
  const result = validateDefinition(def, on.pack, {
    extension: on.extension,
    agentNode,
    aiInputGuard: true,
  });
  return result.ok ? [] : result.errors.map((e) => [e.code, e.path]);
}

interface Plan {
  def?: WorkflowDefinition;
  history?: StepHistoryEntry[];
  stepsExecuted?: number;
  openStep?: OpenStep | null;
  toolApproval?: GateRow | null;
  agentTurnCap?: number;
}

function plan(p: Plan = {}): PlanOutcome {
  return planNextStep({
    runId: RUN,
    definition: p.def ?? definition(),
    catalog: on.pack,
    extension: on.extension,
    stepsExecuted: p.stepsExecuted ?? p.history?.length ?? 0,
    currentNodeId: 'agent',
    openStep: p.openStep ?? null,
    scope: { trigger: { body: { order_id: 'ord_1' } }, nodes: {} },
    latestGate: null,
    stepCeiling: 100,
    lastSensitiveStepSeq: null,
    history: p.history ?? [],
    ...(p.toolApproval === undefined ? {} : { toolApproval: p.toolApproval }),
    ...(p.agentTurnCap === undefined ? {} : { agentTurnCap: p.agentTurnCap }),
  });
}

function step(p: Plan = {}): PlannedStep {
  const outcome = plan(p);
  if (outcome.kind !== 'step' && outcome.kind !== 'resume') throw new Error(outcome.kind);
  return outcome.planned;
}

class ScriptedProvider implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(private readonly replies: string[]) {}
  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(request);
    const text = this.replies.shift();
    if (text === undefined) return Promise.reject(new Error('no scripted reply left'));
    return Promise.resolve({
      text,
      usage: { prompt: 10, completion: 5 },
      model: 'alpha-small',
      finishReason: 'stop',
    });
  }
}

const sends: { method: string; url: string; body?: unknown; idempotencyKey?: string }[] = [];
const http: NodeExecutor = {
  type: 'http_request',
  execute(s: PlannedStep): Promise<StepResult> {
    sends.push({
      method: String(s.input['method']),
      url: String(s.input['url']),
      ...(s.input['body'] === undefined ? {} : { body: s.input['body'] }),
      ...(s.idempotencyKey === null ? {} : { idempotencyKey: s.idempotencyKey }),
    });
    return Promise.resolve({
      kind: 'succeeded',
      output: { status: 200, body: { order_id: 'ord_1', total: 40 } },
      next: s.node.next ?? null,
    });
  },
};

const callLookup = JSON.stringify({
  action: 'call_tool',
  tool: 'lookup_order',
  arguments: { order_id: 'ord_1' },
});
const callRefund = JSON.stringify({
  action: 'call_tool',
  tool: 'refund',
  arguments: { order_id: 'ord_1' },
});
const finish = JSON.stringify({ action: 'finish', result: { decision: 'refund' } });
const deps = (provider: AiProvider) => ({
  provider,
  model: 'alpha-small',
  maxTokens: 512,
  timeoutMs: 5_000,
});

const approved = (stepSeq: number): GateRow => ({
  approvalId: 'apr_1',
  runId: RUN,
  nodeId: 'agent',
  stepSeq,
  status: 'approved',
});

/** Plans and runs every row until the agent hands the run on, the way the worker loop would. */
async function runLoop(provider: AiProvider, def = definition()) {
  const history: StepHistoryEntry[] = [];
  const rows: { planned: PlannedStep; result: StepResult }[] = [];
  const agent = agentExecutor(deps(provider));
  const tool = agentToolExecutor(http);
  for (let i = 0; i < 20; i += 1) {
    const planned = step({ def, history, toolApproval: approved(history.length + 1) });
    const result =
      planned.result ?? (await (planned.nodeType === 'agent' ? agent : tool).execute(planned, ctx));
    rows.push({ planned, result });
    if (result.kind !== 'succeeded') return { rows, history };
    history.push({
      stepSeq: planned.stepSeq,
      nodeId: planned.node.id,
      nodeType: planned.nodeType,
      output: result.output,
    });
    if (result.next !== 'agent') return { rows, history };
  }
  throw new Error('loop did not end');
}

describe('agent node', () => {
  it('REQ-286: a tool schema must be closed, and a GET argument may not repeat a fixed query key', () => {
    const one = (tool: object) =>
      definition({ tools: { lookup_order: { ...tools.lookup_order, ...tool } } });
    const open = { type: 'object', properties: { order_id: { type: 'string' } } };
    expect(errorsOf(one({ input_schema: open }))).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.tools.lookup_order.input_schema',
    ]);
    expect(
      errorsOf(one({ request: { method: 'GET', url: 'http://h/orders?order_id=fixed' } })),
    ).toContainEqual(['invalid_param_type', 'nodes.0.params.tools.lookup_order.request.url']);
  });

  it('REQ-286: only declared arguments are sent, keys sorted, so a re-send sends the same body', () => {
    const def = definition({ tools: { refund: { ...tools.refund, approval: 'none' } } });
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: {
          status: 'tool_call',
          turn: 1,
          tool: 'refund',
          arguments: { order_id: 'o1', amount: 999 },
        },
      },
    ];
    expect(step({ def, history }).input['body']).toEqual({ order_id: 'o1' });
    const nested = definition({
      tools: {
        refund: {
          ...tools.refund,
          approval: 'none',
          input_schema: {
            type: 'object',
            properties: { b: { type: 'object' }, a: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
    });
    const call = (args: object): StepHistoryEntry[] => [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: { status: 'tool_call', turn: 1, tool: 'refund', arguments: args },
      },
    ];
    const first = JSON.stringify(
      step({ def: nested, history: call({ b: { z: 1, y: 2 }, a: 'x' }) }).input['body'],
    );
    const again = JSON.stringify(
      step({ def: nested, history: call({ a: 'x', b: { y: 2, z: 1 } }) }).input['body'],
    );
    expect(first).toBe(again);
    expect(first).toBe('{"a":"x","b":{"y":2,"z":1}}');
  });

  it('REQ-286: an agent prompt is masked by the workflow redaction rules before it leaves Relay', () => {
    const def = definition(
      { prompt: 'Mail {{trigger.body.email}}' },
      { redaction: { paths: ['trigger.body.email'] } },
    );
    const planned = planNextStep({
      runId: RUN,
      definition: def,
      catalog: on.pack,
      extension: on.extension,
      stepsExecuted: 0,
      currentNodeId: 'agent',
      openStep: null,
      scope: { trigger: { body: { email: 'ana@example.com' } }, nodes: {} },
      latestGate: null,
      stepCeiling: 100,
      lastSensitiveStepSeq: null,
      history: [],
    });
    if (planned.kind !== 'step') throw new Error(planned.kind);
    const prompt = planned.planned.input['prompt'];
    expect(typeof prompt === 'string' && prompt.startsWith('Mail ')).toBe(true);
    expect(prompt).not.toContain('ana@example.com');
  });

  it('REQ-286: an agent turn stops before the model once the run has spent max_ai_tokens', async () => {
    const provider = new ScriptedProvider([finish]);
    const result = await agentExecutor(deps(provider)).execute(step(), { ...ctx, aiTokensLeft: 0 });
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'ai_token_cap' } });
    expect(provider.requests).toHaveLength(0);
  });

  it('REQ-286: a write tool waiting to retry resumes under its own approval and key', () => {
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: { status: 'tool_call', turn: 1, tool: 'refund', arguments: { order_id: 'ord_1' } },
      },
    ];
    const open: OpenStep = {
      stepSeq: 2,
      nodeId: 'agent',
      nodeType: 'agent_tool',
      status: 'retry_wait',
      idempotencyKey: `${RUN}:2`,
      attempt: 1,
    };
    expect(
      plan({ history, stepsExecuted: 2, openStep: open, toolApproval: approved(2) }),
    ).toMatchObject({
      kind: 'resume',
      planned: { idempotencyKey: `${RUN}:2`, isSideEffect: true },
    });
    // Without its approval it never sends: the replan parks with no key, which can't match the open row.
    expect(plan({ history, stepsExecuted: 2, openStep: open, toolApproval: null }).kind).toBe(
      'snapshot_mismatch',
    );
  });

  it('REQ-286: publishes only with the extension catalog and RELAY_AGENT_NODE on', () => {
    expect(errorsOf(definition())).toEqual([]);
    expect(errorsOf(definition(), false)).toContainEqual(['invalid_node_type', 'nodes.0.type']);
    const refused = validateDefinition(definition(), off.pack, { agentNode: true });
    expect(refused.ok ? [] : refused.errors.map((e) => e.code)).toContain('invalid_node_type');
  });

  it('REQ-286: publish refuses tools the model could aim, unsafe headers and bad bounds', () => {
    const one = (tool: object) =>
      definition({ tools: { lookup_order: { ...tools.lookup_order, ...tool } } });
    expect(
      errorsOf(one({ request: { method: 'GET', url: 'http://h/{{trigger.body.u}}' } })),
    ).toContainEqual(['invalid_param_type', 'nodes.0.params.tools.lookup_order.request.url']);
    expect(
      errorsOf(
        one({ request: { method: 'GET', url: 'http://h/x', headers: { auth: { $secret: 'K' } } } }),
      ),
    ).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.tools.lookup_order.request.headers.auth',
    ]);
    expect(errorsOf(one({ input_schema: { type: 'string' } }))).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.tools.lookup_order.input_schema',
    ]);
    expect(errorsOf(definition({ tools: { 'Bad-Name': tools.lookup_order } }))).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.tools.Bad-Name',
    ]);
    const eleven = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`t${String(i)}`, tools.lookup_order]),
    );
    expect(errorsOf(definition({ tools: eleven }))).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.tools',
    ]);
    expect(errorsOf(definition({ max_turns: 21 }))).toContainEqual([
      'invalid_param_type',
      'nodes.0.params.max_turns',
    ]);
    expect(errorsOf(definition({}, { guards: { ai_input: 'record' } }))).toContainEqual([
      'invalid_guards',
      'guards',
    ]);
  });

  it('REQ-286: each model turn and each tool call is its own step_seq, with the call keyed by it', async () => {
    sends.length = 0;
    const provider = new ScriptedProvider([callLookup, callRefund, finish]);
    const { rows } = await runLoop(provider);
    expect(rows.map((r) => [r.planned.stepSeq, r.planned.nodeType])).toEqual([
      [1, 'agent'],
      [2, 'agent_tool'],
      [3, 'agent'],
      [4, 'agent_tool'],
      [5, 'agent'],
    ]);
    // A GET reads and carries no key; the POST is a side effect keyed {run_id}:{step_seq} (D-004).
    expect(rows[1]?.planned.isSideEffect).toBe(false);
    expect(sends).toEqual([
      { method: 'GET', url: 'http://localhost:9210/orders' },
      {
        method: 'POST',
        url: 'http://localhost:9210/refunds',
        body: { order_id: 'ord_1' },
        idempotencyKey: `${RUN}:4`,
      },
    ]);
    const last = rows.at(-1)?.result;
    expect(last).toMatchObject({
      kind: 'succeeded',
      output: { status: 'final', turn: 3, result: { decision: 'refund' } },
      next: 'after',
    });
    // The second turn's prompt carries the first call and its result, quoted as data.
    const second = provider.requests[1]?.messages ?? [];
    expect(second.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(second[3]?.content).toContain('Result of lookup_order (HTTP 200)');
    expect(second[3]?.content).toContain('"total":40');
  });

  it('REQ-286: a GET tool sends its arguments as the query', () => {
    const planned = step({
      history: [
        {
          stepSeq: 1,
          nodeId: 'agent',
          nodeType: 'agent',
          output: JSON.parse(
            callLookup.replace('call_tool', 'tool_call').replace('"action"', '"status"'),
          ),
        },
      ],
    });
    expect(planned.input).toEqual({
      tool: 'lookup_order',
      method: 'GET',
      url: 'http://localhost:9210/orders',
      query: { order_id: 'ord_1' },
    });
  });

  it('REQ-286: a tool that writes waits for its own approval at its own step_seq before any send', () => {
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: { status: 'tool_call', turn: 1, tool: 'refund', arguments: { order_id: 'ord_1' } },
      },
    ];
    const parked = step({ history });
    expect(parked).toMatchObject({
      stepSeq: 2,
      nodeType: 'agent_tool',
      isSideEffect: false,
      idempotencyKey: null,
    });
    expect(parked.result).toMatchObject({ kind: 'wait_approval' });
    if (parked.result?.kind !== 'wait_approval') throw new Error('not parked');
    expect(parked.result.message).toContain('refund (POST http://localhost:9210/refunds)');
    // An approval elsewhere, or one not approved, never lets it send.
    for (const other of [
      approved(1),
      { ...approved(2), status: 'pending' as const },
      { ...approved(2), nodeId: 'x' },
    ]) {
      expect(step({ history, toolApproval: other }).result?.kind).toBe('wait_approval');
    }
    const open: OpenStep = {
      stepSeq: 2,
      nodeId: 'agent',
      nodeType: 'agent_tool',
      status: 'waiting',
      idempotencyKey: null,
      attempt: 1,
    };
    const resumed = plan({ history, stepsExecuted: 2, openStep: open, toolApproval: approved(2) });
    expect(resumed.kind).toBe('resume');
    if (resumed.kind !== 'resume') throw new Error(resumed.kind);
    expect(resumed.planned).toMatchObject({ isSideEffect: true, idempotencyKey: `${RUN}:2` });
    expect(resumed.planned.result).toBeUndefined();
  });

  it('REQ-286: approval none lets a write send without waiting; approval each_call makes a read wait', () => {
    const def = definition({
      tools: {
        refund: { ...tools.refund, approval: 'none' },
        lookup_order: { ...tools.lookup_order, approval: 'each_call' },
      },
    });
    const call = (tool: string): StepHistoryEntry[] => [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: { status: 'tool_call', turn: 1, tool, arguments: { order_id: 'o' } },
      },
    ];
    expect(step({ def, history: call('refund') })).toMatchObject({
      isSideEffect: true,
      idempotencyKey: `${RUN}:2`,
    });
    expect(step({ def, history: call('lookup_order') }).result?.kind).toBe('wait_approval');
  });

  it('REQ-286: a reclaimed dispatching tool call replans with the same key; a changed row is a mismatch', () => {
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: { status: 'tool_call', turn: 1, tool: 'refund', arguments: { order_id: 'ord_1' } },
      },
    ];
    const open: OpenStep = {
      stepSeq: 2,
      nodeId: 'agent',
      nodeType: 'agent_tool',
      status: 'dispatching',
      idempotencyKey: `${RUN}:2`,
      attempt: 1,
    };
    const again = plan({ history, stepsExecuted: 2, openStep: open, toolApproval: approved(2) });
    expect(again).toMatchObject({
      kind: 'resume',
      planned: { idempotencyKey: `${RUN}:2`, input: { body: { order_id: 'ord_1' } } },
    });
    expect(plan({ history, stepsExecuted: 2, openStep: { ...open, nodeType: 'agent' } }).kind).toBe(
      'snapshot_mismatch',
    );
    expect(
      plan({
        history,
        stepsExecuted: 2,
        openStep: { ...open, idempotencyKey: `${RUN}:9` },
        toolApproval: approved(2),
      }).kind,
    ).toBe('snapshot_mismatch');
  });

  it('REQ-286: the last turn may only finish, so the loop is bounded by max_turns', async () => {
    const def = definition({ max_turns: 2 });
    const provider = new ScriptedProvider([callLookup, callLookup, callLookup]);
    const { rows } = await runLoop(provider, def);
    expect(rows.map((r) => r.planned.nodeType)).toEqual(['agent', 'agent_tool', 'agent']);
    expect(rows.at(-1)?.result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_output_invalid' },
    });
    // One repair, as the ai node allows, then the step fails.
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests[1]?.messages[0]?.content).toContain('This is your last turn');
  });

  it("REQ-765: the org plan's agent_turns lowers an agent's turn cap, and never raises it", () => {
    const def = definition({ max_turns: 5 });
    expect(step({ def, agentTurnCap: 2 }).agentTurn?.maxTurns).toBe(2);
    expect(step({ def, agentTurnCap: 10 }).agentTurn?.maxTurns).toBe(5);
    expect(step({ def }).agentTurn?.maxTurns).toBe(5);
  });

  it('REQ-286: the run step cap still counts every turn and call', () => {
    const def = definition({}, { limits: { max_steps: 2 } });
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: {
          status: 'tool_call',
          turn: 1,
          tool: 'lookup_order',
          arguments: { order_id: 'o' },
        },
      },
      {
        stepSeq: 2,
        nodeId: 'agent',
        nodeType: 'agent_tool',
        output: { status: 'tool_result', tool: 'lookup_order', http_status: 200, body: {} },
      },
    ];
    expect(plan({ def, history })).toMatchObject({
      kind: 'cap_exceeded',
      error: { code: 'max_steps_exceeded' },
    });
  });

  it('REQ-286: a model reply naming an unlisted tool or bad arguments gets one repair', async () => {
    const bad = JSON.stringify({ action: 'call_tool', tool: 'delete_everything', arguments: {} });
    const provider = new ScriptedProvider([bad, finish]);
    const result = await agentExecutor(deps(provider)).execute(step(), ctx);
    expect(result).toMatchObject({ kind: 'succeeded', output: { status: 'final' } });
    expect(provider.requests[1]?.messages.at(-1)?.content).toContain('did not validate');
  });

  it('REQ-570: an agent turn sends first, then repair for its one repair, under the step key', async () => {
    const bad = JSON.stringify({ action: 'call_tool', tool: 'delete_everything', arguments: {} });
    const provider = new ScriptedProvider([bad, finish]);
    await agentExecutor(deps(provider)).execute(step(), ctx);
    expect(provider.requests.map((r) => r.callPhase)).toEqual(['first', 'repair']);
    expect(new Set(provider.requests.map((r) => r.stepKey)).size).toBe(1);
  });

  it('REQ-422: an agent turn never asks the cache, even in a run that opted in', async () => {
    const provider = new ScriptedProvider([finish]);
    await agentExecutor(deps(provider)).execute(step(), {
      ...ctx,
      aiCache: true,
      workspaceId: 'ws_a',
    });
    expect(provider.requests.map((r) => [r.cacheAllowed, r.cacheScope])).toEqual([
      [undefined, undefined],
    ]);
  });

  it('REQ-286: a long tool result is cut in the prompt, never in the row', async () => {
    const body = { text: 'x'.repeat(AGENT_RESULT_PROMPT_CHARS * 2) };
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: {
          status: 'tool_call',
          turn: 1,
          tool: 'lookup_order',
          arguments: { order_id: 'o' },
        },
      },
      {
        stepSeq: 2,
        nodeId: 'agent',
        nodeType: 'agent_tool',
        output: { status: 'tool_result', tool: 'lookup_order', http_status: 200, body },
      },
    ];
    const provider = new ScriptedProvider([finish]);
    await agentExecutor(deps(provider)).execute(step({ history }), ctx);
    const message = provider.requests[0]?.messages[3]?.content ?? '';
    expect(message).toContain(`[cut at ${String(AGENT_RESULT_PROMPT_CHARS)} characters]`);
    expect(message.length).toBeLessThan(AGENT_RESULT_PROMPT_CHARS + 300);
  });

  it('REQ-286: a loop starts fresh after the agent finished, and out-of-order rows are refused', () => {
    const done: StepHistoryEntry = {
      stepSeq: 1,
      nodeId: 'agent',
      nodeType: 'agent',
      output: { status: 'final', turn: 1, result: {} },
    };
    expect(agentLoopState([done], 'agent')).toEqual({ kind: 'turn', turn: 1, exchanges: [] });
    const orphan: StepHistoryEntry = {
      stepSeq: 2,
      nodeId: 'agent',
      nodeType: 'agent_tool',
      output: {},
    };
    expect(agentLoopState([done, orphan], 'agent').kind).toBe('corrupt');
    expect(plan({ history: [done, orphan] }).kind).toBe('snapshot_mismatch');
  });

  it('REQ-286: publish reports every malformed tool part at its own path', () => {
    const tool = (patch: object) => ({ ...tools.lookup_order, ...patch });
    const cases: [Record<string, unknown>, string][] = [
      [{ tools: { t: 'x' } }, 'tools.t'],
      [{ tools: [] }, 'tools'],
      [{ tools: {} }, 'tools'],
      [{ tools: { t: tool({ extra: 1 }) } }, 'tools.t.extra'],
      [{ tools: { t: tool({ description: '' }) } }, 'tools.t.description'],
      [{ tools: { t: tool({ approval: 'sometimes' }) } }, 'tools.t.approval'],
      [{ tools: { t: tool({ request: 'GET /x' }) } }, 'tools.t.request'],
      [
        { tools: { t: tool({ request: { method: 'PATCH', url: 'http://h/x' } }) } },
        'tools.t.request.method',
      ],
      [
        { tools: { t: tool({ request: { method: 'GET', url: 'http://h/x', body: {} } }) } },
        'tools.t.request.body',
      ],
      [
        { tools: { t: tool({ request: { method: 'GET', url: 'http://u:p@h/x' } }) } },
        'tools.t.request.url',
      ],
      [
        { tools: { t: tool({ request: { method: 'GET', url: 'ftp://h/x' } }) } },
        'tools.t.request.url',
      ],
      [
        { tools: { t: tool({ request: { method: 'GET', url: 'http://h/x', headers: 'a' } }) } },
        'tools.t.request.headers',
      ],
      [
        {
          tools: {
            t: tool({
              input_schema: {
                type: 'object',
                properties: {},
                additionalProperties: false,
                minProperties: 'x',
              },
            }),
          },
        },
        'tools.t.input_schema',
      ],
      [{ max_turns: 1.5 }, 'max_turns'],
    ];
    for (const [params, path] of cases) {
      expect(errorsOf(definition(params)), path).toContainEqual([
        'invalid_param_type',
        `nodes.0.params.${path}`,
      ]);
    }
  });

  it('REQ-286: rows that are not one agent loop are refused as out of order', () => {
    const call = { status: 'tool_call', turn: 1, tool: 'lookup_order', arguments: {} };
    const row = (stepSeq: number, nodeType: string, output: unknown): StepHistoryEntry => ({
      stepSeq,
      nodeId: 'agent',
      nodeType,
      output,
    });
    for (const rows of [
      [row(1, 'agent', { status: 'thinking' })],
      [row(1, 'agent', call), row(2, 'agent', call)],
      [row(1, 'agent', call), row(2, 'agent_tool', 'text')],
      [row(1, 'delay', {})],
    ]) {
      expect(agentLoopState(rows, 'agent').kind).toBe('corrupt');
    }
    expect(agentLoopState([row(1, 'agent', call)], 'agent')).toMatchObject({
      kind: 'tool',
      turn: 1,
    });
  });

  it('REQ-286: a provider failure keeps its class, and a failed send stays the step result', async () => {
    const down: AiProvider = {
      complete: () => Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'slow')),
    };
    expect(await agentExecutor(deps(down)).execute(step(), ctx)).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_timeout' },
    });
    // After a bad first reply, a failed repair call still reports the tokens of the first.
    let n = 0;
    const flaky: AiProvider = {
      complete: () => {
        n += 1;
        return n === 1
          ? Promise.resolve({
              text: 'no',
              usage: { prompt: 3, completion: 1 },
              model: 'm',
              finishReason: 'stop',
            })
          : Promise.reject(new UpstreamError('upstream_network', 'transient', 'reset'));
      },
    };
    expect(await agentExecutor(deps(flaky)).execute(step(), ctx)).toMatchObject({
      kind: 'failed',
      tokens: { prompt: 3, completion: 1 },
    });
    // The first reply used the run's last tokens, so the repair is never asked for.
    const capped = new ScriptedProvider(['no']);
    expect(
      await agentExecutor(deps(capped)).execute(step(), { ...ctx, aiTokensLeft: 10 }),
    ).toMatchObject({
      kind: 'failed',
      error: { code: 'ai_token_cap' },
    });
    expect(capped.requests).toHaveLength(1);
    const failing: NodeExecutor = {
      type: 'http_request',
      execute: () =>
        Promise.resolve({
          kind: 'failed',
          class: 'permanent',
          error: { code: 'upstream_http', message: '404', status: 404 },
        }),
    };
    const history: StepHistoryEntry[] = [
      {
        stepSeq: 1,
        nodeId: 'agent',
        nodeType: 'agent',
        output: {
          status: 'tool_call',
          turn: 1,
          tool: 'lookup_order',
          arguments: { order_id: 'o' },
        },
      },
    ];
    expect(await agentToolExecutor(failing).execute(step({ history }), ctx)).toMatchObject({
      kind: 'failed',
      error: { code: 'upstream_http' },
    });
  });

  it('REQ-286: an agent step without its planned turn never reaches the model', async () => {
    // A turn's plan with its agent turn taken away, as a planner bug would hand it over.
    const bare = step({ history: [] });
    Reflect.deleteProperty(bare, 'agentTurn');
    await expect(
      agentExecutor(deps(new ScriptedProvider([finish]))).execute(bare, ctx),
    ).rejects.toThrow('without its prompt');
  });
});

describe('agent node per-node model (REQ-289)', () => {
  const allowed = new Set(['alpha-small', 'beta-large']);
  const pinned = (provider: AiProvider) =>
    agentExecutor({ ...deps(provider), allowedModels: allowed });

  it('REQ-289: an agent turn asks for its pinned model on both the first and the repair call', async () => {
    const bad = JSON.stringify({ action: 'call_tool', tool: 'nope', arguments: {} });
    const provider = new ScriptedProvider([bad, finish]);
    const result = await pinned(provider).execute(step(), {
      ...ctx,
      nodeModels: { agent: 'beta-large' },
    });
    expect(result.kind).toBe('succeeded');
    expect(provider.requests.map((r) => r.model)).toEqual(['beta-large', 'beta-large']);
    if (result.kind !== 'succeeded') throw new Error(result.kind);
    expect(result.attempts?.map((a) => a.kind === 'ai_call' && a.modelRequested)).toEqual([
      'beta-large',
      'beta-large',
    ]);
  });

  it('REQ-289: an agent turn whose pinned model left the allowlist fails before any call', async () => {
    const provider = new ScriptedProvider([finish]);
    const result = await pinned(provider).execute(step(), {
      ...ctx,
      nodeModels: { agent: 'huge' },
    });
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_model_not_allowed' },
    });
    expect(provider.requests).toHaveLength(0);
  });

  it('REQ-289: with per-node models on, an agent turn without its run pin refuses to guess', async () => {
    await expect(pinned(new ScriptedProvider([finish])).execute(step(), ctx)).rejects.toThrow(
      'no pinned models',
    );
  });

  it('REQ-289: with the feature off an agent turn keeps the default model', async () => {
    const provider = new ScriptedProvider([finish]);
    await agentExecutor(deps(provider)).execute(step(), {
      ...ctx,
      nodeModels: { agent: 'beta-large' },
    });
    expect(provider.requests.map((r) => r.model)).toEqual(['alpha-small']);
  });
});
