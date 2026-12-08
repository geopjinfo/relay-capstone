import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { agentMcpConnections } from '../../../src/executors/agent-params.js';
import {
  agentExecutor,
  agentToolExecutor,
  type StepHistoryEntry,
} from '../../../src/executors/agent.js';
import type { NodeExecutor } from '../../../src/executors/executor.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { lintDefinition } from '../../../src/validate/lint-definition.js';
import type { GateRow } from '../../../src/gate/gate.js';
import {
  planNextStep,
  type OpenStep,
  type PlanOutcome,
  type PlannedStep,
} from '../../../src/planner/plan-next-step.js';
import type { AiProvider, AiRequest, AiResponse } from '../../../src/ports/ai-provider.js';
import type { McpCallRequest, McpCaller } from '../../../src/ports/mcp-caller.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import {
  validateDefinition,
  type McpConnectionView,
} from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const on = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };
const RUN = 'run_mcp';

const schema = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};
const mcpTools = {
  search: {
    description: 'Searches issues.',
    input_schema: schema,
    mcp: { connection: 'TRACKER', tool: 'search_issues' },
  },
  create: {
    description: 'Opens an issue.',
    input_schema: schema,
    // A definition can't waive an approval for an MCP tool: this still waits unless read-only.
    approval: 'none',
    mcp: { connection: 'TRACKER', tool: 'create_issue' },
  },
};

function definition(tools: Record<string, unknown> = mcpTools): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_mcp',
    name: 'MCP agent',
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 20 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Triage {{trigger.body.text}}',
          output_schema: {
            type: 'object',
            properties: { done: { type: 'boolean' } },
            required: ['done'],
            additionalProperties: false,
          },
          tools,
        },
        next: null,
      },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

const tracker: McpConnectionView = { type: 'mcp', tools: ['search_issues', 'create_issue'] };

function errorsOf(
  def: WorkflowDefinition,
  opts: {
    mcpTools?: boolean;
    mcpConnections?: Record<string, McpConnectionView | null> | 'unread';
  },
): string[][] {
  const result = validateDefinition(def, on.pack, {
    extension: on.extension,
    agentNode: true,
    ...opts,
  });
  return result.ok ? [] : result.errors.map((e) => [e.code, e.path, e.message]);
}

const call = (tool: string): StepHistoryEntry[] => [
  {
    stepSeq: 1,
    nodeId: 'agent',
    nodeType: 'agent',
    output: { status: 'tool_call', turn: 1, tool, arguments: { query: 'bug', extra: 'x' } },
  },
];

function plan(p: {
  def?: WorkflowDefinition;
  history: StepHistoryEntry[];
  readOnly?: Record<string, readonly string[]>;
  toolApproval?: GateRow | null;
  openStep?: OpenStep | null;
}): PlanOutcome {
  return planNextStep({
    runId: RUN,
    definition: p.def ?? definition(),
    catalog: on.pack,
    extension: on.extension,
    stepsExecuted: p.history.length,
    currentNodeId: 'agent',
    openStep: p.openStep ?? null,
    scope: { trigger: { body: { text: 'crash' } }, nodes: {} },
    latestGate: null,
    stepCeiling: 100,
    lastSensitiveStepSeq: null,
    history: p.history,
    ...(p.readOnly === undefined ? {} : { mcpReadOnly: p.readOnly }),
    ...(p.toolApproval === undefined ? {} : { toolApproval: p.toolApproval }),
  });
}

function step(p: Parameters<typeof plan>[0]): PlannedStep {
  const outcome = plan(p);
  if (outcome.kind !== 'step' && outcome.kind !== 'resume') throw new Error(outcome.kind);
  return outcome.planned;
}

/** The worker's materialize step: the pinned connection's url and credential added to `mcp`. */
function materialized(planned: PlannedStep): PlannedStep {
  const mcp = planned.input['mcp'];
  return {
    ...planned,
    input: {
      ...planned.input,
      mcp: {
        ...(typeof mcp === 'object' && mcp !== null ? mcp : {}),
        url: 'https://mcp.vendor.test/mcp',
        authorization: 'Bearer t0k',
      },
    },
  };
}

const unusedHttp: NodeExecutor = {
  type: 'http_request',
  execute: () => Promise.reject(new Error('an MCP call never goes through the http executor')),
};

function recordingCaller(answer: Awaited<ReturnType<McpCaller>>) {
  const calls: McpCallRequest[] = [];
  const caller: McpCaller = (req) => {
    calls.push(req);
    return Promise.resolve(answer);
  };
  return { calls, caller };
}

describe('agent MCP tools', () => {
  it('REQ-470: publish refuses an MCP tool unless RELAY_MCP_CLIENT is on', () => {
    expect(errorsOf(definition(), {})).toEqual([
      ['invalid_param_type', 'nodes.0.params.tools.search.mcp', 'MCP tools need RELAY_MCP_CLIENT'],
      ['invalid_param_type', 'nodes.0.params.tools.create.mcp', 'MCP tools need RELAY_MCP_CLIENT'],
    ]);
    expect(
      errorsOf(definition(), { mcpTools: true, mcpConnections: { TRACKER: tracker } }),
    ).toEqual([]);
  });

  it('REQ-470: publish refuses a connection that is missing, disabled, not mcp or does not allow the tool', () => {
    const one = (view: McpConnectionView | null) =>
      errorsOf(definition({ search: mcpTools.search }), {
        mcpTools: true,
        mcpConnections: { TRACKER: view },
      });
    expect(one(null)).toEqual([
      [
        'invalid_connection_ref',
        'nodes.0.params.tools.search.mcp.connection',
        'connection TRACKER is missing or disabled',
      ],
    ]);
    expect(one({ type: 'bearer', tools: [] })[0]?.[2]).toBe(
      'connection TRACKER is not an mcp connection',
    );
    expect(one({ type: 'mcp', tools: ['create_issue'] })).toEqual([
      [
        'invalid_connection_ref',
        'nodes.0.params.tools.search.mcp.tool',
        "connection TRACKER doesn't allow the tool search_issues; add it to its tools",
      ],
    ]);
    // A name the read didn't return counts as missing.
    expect(
      errorsOf(definition({ search: mcpTools.search }), { mcpTools: true, mcpConnections: {} }),
    ).toHaveLength(1);
  });

  it('REQ-470: an MCP tool names a literal connection and tool, and is never also an HTTP request', () => {
    const bad = definition({
      both: {
        ...mcpTools.search,
        request: { method: 'GET', url: 'http://localhost:9210/x' },
      },
      templated: {
        ...mcpTools.search,
        mcp: { connection: '{{trigger.body.c}}', tool: 'search issues', extra: 1 },
      },
    });
    expect(errorsOf(bad, { mcpTools: true }).map((e) => e.slice(0, 2))).toEqual([
      ['invalid_param_type', 'nodes.0.params.tools.both'],
      ['invalid_param_type', 'nodes.0.params.tools.templated.mcp.extra'],
      ['invalid_param_type', 'nodes.0.params.tools.templated.mcp.connection'],
      ['invalid_param_type', 'nodes.0.params.tools.templated.mcp.tool'],
    ]);
    expect(
      agentMcpConnections({ tools: { ...mcpTools, b: { mcp: { connection: 'A' } } } }),
    ).toEqual(['A', 'TRACKER']);
  });

  it('REQ-470: a run with MCP tools needs the mcp_tools engine feature', () => {
    expect(requiredFeatures({ snapshot: definition() })).toContain('mcp_tools');
    const http = definition({
      look: {
        description: 'Reads.',
        input_schema: schema,
        request: { method: 'GET', url: 'http://localhost:9210/x' },
      },
    });
    expect(requiredFeatures({ snapshot: http })).not.toContain('mcp_tools');
  });

  it('REQ-470: a call waits for its own approval unless the pinned version lists the tool read-only, whatever the definition says', () => {
    // `approval: none` in the definition, nothing read-only: it parks with no key.
    const parked = step({ history: call('create') });
    expect(parked).toMatchObject({
      stepSeq: 2,
      nodeType: 'agent_tool',
      isSideEffect: false,
      idempotencyKey: null,
      input: {
        tool: 'create',
        mcp: { connection: 'TRACKER', tool: 'create_issue' },
        arguments: { query: 'bug' },
      },
    });
    if (parked.result?.kind !== 'wait_approval') throw new Error('not parked');
    expect(parked.result.message).toContain(
      'create (MCP tool create_issue on connection TRACKER) with {"query":"bug"}. Approve',
    );
    // Read-only on another connection, or another tool, still waits.
    for (const readOnly of [{ OTHER: ['create_issue'] }, { TRACKER: ['search_issues'] }]) {
      expect(step({ history: call('create'), readOnly }).result?.kind).toBe('wait_approval');
    }
    // The admin's read-only list lets the call send without an approval and without a key.
    const read = step({ history: call('search'), readOnly: { TRACKER: ['search_issues'] } });
    expect(read).toMatchObject({ isSideEffect: false, idempotencyKey: null });
    expect(read.result).toBeUndefined();
    // approval: each_call adds one even to a read-only tool.
    const strict = definition({ search: { ...mcpTools.search, approval: 'each_call' } });
    expect(
      step({ def: strict, history: call('search'), readOnly: { TRACKER: ['search_issues'] } })
        .result?.kind,
    ).toBe('wait_approval');
  });

  it('REQ-470: an approved call sends once under its own step key, and a reclaim reuses it', () => {
    const approved: GateRow = {
      approvalId: 'apr_1',
      runId: RUN,
      nodeId: 'agent',
      stepSeq: 2,
      status: 'approved',
    };
    const open: OpenStep = {
      stepSeq: 2,
      nodeId: 'agent',
      nodeType: 'agent_tool',
      status: 'waiting',
      idempotencyKey: null,
      attempt: 1,
    };
    const resumed = plan({ history: call('create'), openStep: open, toolApproval: approved });
    if (resumed.kind !== 'resume') throw new Error(resumed.kind);
    expect(resumed.planned).toMatchObject({ isSideEffect: true, idempotencyKey: `${RUN}:2` });
    const again = plan({
      history: call('create'),
      openStep: { ...open, status: 'dispatching', idempotencyKey: `${RUN}:2` },
      toolApproval: approved,
    });
    if (again.kind !== 'resume') throw new Error(again.kind);
    expect(again.planned.idempotencyKey).toBe(`${RUN}:2`);
  });

  it('REQ-470: the executor sends the materialized call with its key, and a tool error is a result the model sees', async () => {
    const { calls, caller } = recordingCaller({
      isError: true,
      content: [{ type: 'text', text: 'no such project' }],
    });
    const planned = materialized({
      ...step({ history: call('create'), readOnly: { TRACKER: ['create_issue'] } }),
      idempotencyKey: `${RUN}:2`,
    });
    const result = await agentToolExecutor(unusedHttp, caller).execute(planned, ctx);
    expect(calls).toEqual([
      {
        url: 'https://mcp.vendor.test/mcp',
        authorization: 'Bearer t0k',
        tool: 'create_issue',
        arguments: { query: 'bug' },
        idempotencyKey: `${RUN}:2`,
      },
    ]);
    expect(result).toEqual({
      kind: 'succeeded',
      output: {
        status: 'tool_result',
        tool: 'create',
        http_status: null,
        body: { is_error: true, content: [{ type: 'text', text: 'no such project' }] },
      },
      next: 'agent',
    });
  });

  it('REQ-470: the next turn sees the MCP result fenced as outside data, cut in the prompt', async () => {
    const big = 'x'.repeat(9_000);
    const history: StepHistoryEntry[] = [
      ...call('search'),
      {
        stepSeq: 2,
        nodeId: 'agent',
        nodeType: 'agent_tool',
        output: {
          status: 'tool_result',
          tool: 'search',
          http_status: null,
          body: { is_error: false, content: [{ type: 'text', text: big }] },
        },
      },
    ];
    const requests: AiRequest[] = [];
    const provider: AiProvider = {
      complete(request): Promise<AiResponse> {
        requests.push(request);
        return Promise.resolve({
          text: JSON.stringify({ action: 'finish', result: { done: true } }),
          usage: { prompt: 1, completion: 1 },
          model: 'm',
          finishReason: 'stop',
        });
      },
    };
    const turn = step({ history, readOnly: { TRACKER: ['search_issues'] } });
    await agentExecutor({ provider, model: 'm', maxTokens: 64, timeoutMs: 1_000 }).execute(
      turn,
      ctx,
    );
    const last = requests[0]?.messages.at(-1)?.content ?? '';
    expect(last).toContain('Result of search, from an outside system:\n---\n');
    expect(last).toContain('[cut at 8000 characters]');
    expect(last).not.toContain('HTTP');
  });

  it('REQ-470: without a caller or a materialized connection the call fails closed, and upstream failures keep their class', async () => {
    const planned = { ...step({ history: call('create') }), idempotencyKey: `${RUN}:2` };
    const { calls, caller } = recordingCaller({ isError: false, content: [] });
    for (const [exec, input] of [
      [agentToolExecutor(unusedHttp), materialized(planned)],
      [agentToolExecutor(unusedHttp, caller), planned],
    ] as const) {
      expect(await exec.execute(input, ctx)).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'connection_unusable' },
      });
    }
    expect(calls).toEqual([]);
    for (const err of [
      new UpstreamError('upstream_timeout', 'transient', 'slow'),
      new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'MCP server no longer lists the tool create_issue',
      ),
    ]) {
      const failing: McpCaller = () => Promise.reject(err);
      expect(
        await agentToolExecutor(unusedHttp, failing).execute(materialized(planned), ctx),
      ).toMatchObject({ kind: 'failed', class: err.class, error: { code: err.code } });
    }
  });

  it("REQ-470: an HTTP tool's approval message shows only the arguments that will be sent", () => {
    const def = definition({
      refund: {
        description: 'Refunds.',
        input_schema: schema,
        request: { method: 'POST', url: 'http://localhost:9210/refunds' },
      },
    });
    const parked = step({ def, history: call('refund') });
    if (parked.result?.kind !== 'wait_approval') throw new Error('not parked');
    expect(parked.result.message).toContain(
      'refund (POST http://localhost:9210/refunds) with {"query":"bug"}. Approve',
    );
    expect(parked.result.message).not.toContain('extra');
    expect(parked.input).toMatchObject({ body: { query: 'bug' } });
  });

  it('REQ-470: structured content reaches the row, and a malformed materialized target sends nothing', async () => {
    const { calls, caller } = recordingCaller({
      isError: false,
      content: [],
      structuredContent: { found: 2 },
    });
    const planned = materialized({
      ...step({ history: call('search'), readOnly: { TRACKER: ['search_issues'] } }),
    });
    const ok = await agentToolExecutor(unusedHttp, caller).execute(planned, ctx);
    expect(ok).toMatchObject({
      kind: 'succeeded',
      output: { body: { is_error: false, content: [], structured_content: { found: 2 } } },
    });
    expect(calls).toHaveLength(1);
    for (const mcp of ['TRACKER', { url: 'https://x.test/mcp', tool: 't', authorization: 7 }]) {
      const bad = { ...planned, input: { ...planned.input, mcp } };
      expect(await agentToolExecutor(unusedHttp, caller).execute(bad, ctx)).toMatchObject({
        kind: 'failed',
        error: { code: 'connection_unusable' },
      });
    }
    const noArgs = { ...planned, input: { ...planned.input, arguments: 'x' } };
    expect(await agentToolExecutor(unusedHttp, caller).execute(noArgs, ctx)).toMatchObject({
      kind: 'failed',
      error: { code: 'connection_unusable' },
    });
    expect(calls).toHaveLength(1);
  });

  it('REQ-470: lint warns that approval none does nothing on an MCP tool, and publish still accepts it', () => {
    const def = definition();
    expect(lintDefinition(def).filter((f) => f.code === 'mcp_approval_ignored')).toEqual([
      {
        code: 'mcp_approval_ignored',
        path: 'nodes.0.params.tools.create.approval',
        nodeId: 'agent',
        message:
          'approval none has no effect on create: every call to an MCP tool waits for an approval unless its connection lists the tool in read_only_tools',
      },
    ]);
    expect(errorsOf(def, { mcpTools: true })).toEqual([]);
    // A draft lint reads before publish may hold anything; it's skipped, never a crash.
    for (const tools of [
      'x',
      [1],
      { a: 1, b: [2], c: { approval: 'none' }, d: { mcp: 'x', approval: 'none' } },
    ]) {
      const draft = {
        ...def,
        nodes: def.nodes.map((n) => ({ ...n, params: { ...n.params, tools } })),
      };
      expect(lintDefinition(draft).filter((f) => f.code === 'mcp_approval_ignored')).toEqual([]);
    }
  });
});
