import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalList, ErrorBody, Run, TriggerResponse } from '@relay/contract';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// REQ-470 part three: an agent calling tools on a real Streamable HTTP server, end to end on the
// production profile. One local server plays the MCP server (the 2025-11-25 transport, with an
// initialize handshake and a session) and an OpenAI-compatible model whose replies the test
// scripts. The api and worker run in this process.
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const MCP_TOKEN = 'Bearer mcp-e2e-token-0001';
const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_AGENT_NODE: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 3).toString('base64'),
  RELAY_CONNECTIONS: 'true',
  RELAY_MCP_CLIENT: 'true',
};
const TOOL_SCHEMA = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};

interface Rpc {
  readonly method: string;
  readonly id: number | string | undefined;
  readonly params: Readonly<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcOf(raw: string): Rpc | null {
  const v: unknown = JSON.parse(raw);
  if (!isRecord(v) || typeof v['method'] !== 'string') return null;
  const id = v['id'];
  return {
    method: v['method'],
    id: typeof id === 'number' || typeof id === 'string' ? id : undefined,
    params: isRecord(v['params']) ? v['params'] : {},
  };
}

/** What the MCP server lists and what it saw, reset per test. */
const mcp = {
  listed: new Set<string>(),
  calls: new Array<{ name: unknown; args: unknown; meta: unknown; auth: string | undefined }>(),
  /** Bytes of padding in each tool answer, to push one past the worker's cap. */
  padding: 0,
  reset() {
    this.listed = new Set(['search_issues', 'create_issue']);
    this.calls.length = 0;
    this.padding = 0;
  },
};

/** The model's replies, in order; each request takes the next one. */
const model = { replies: new Array<string>(), requests: 0, bodies: new Array<string>() };

let db: TestDatabase | undefined;
let stack: InProcessStack | undefined;
let server: Server | undefined;
let base = '';

function answerMcp(rpc: Rpc, req: IncomingMessage, res: ServerResponse): void {
  const reply = (result: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-e2e' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  };
  if (rpc.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  if (rpc.method === 'initialize') {
    reply({
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'tracker', version: '1' },
    });
    return;
  }
  if (rpc.method === 'tools/list') {
    // Both claim to be read-only; only the connection's read_only_tools counts.
    reply({
      tools: [...mcp.listed].map((name) => ({
        name,
        inputSchema: TOOL_SCHEMA,
        annotations: { readOnlyHint: true },
      })),
    });
    return;
  }
  if (rpc.method === 'tools/call') {
    mcp.calls.push({
      name: rpc.params['name'],
      args: rpc.params['arguments'],
      meta: rpc.params['_meta'],
      auth: req.headers.authorization,
    });
    reply({
      content: [
        { type: 'text', text: `${String(rpc.params['name'])} done${'x'.repeat(mcp.padding)}` },
      ],
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'no' } }));
}

function answerModel(raw: string, res: ServerResponse): void {
  model.requests += 1;
  model.bodies.push(raw);
  const content = model.replies.shift() ?? '{"action":"finish","result":{"done":false}}';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: `cmpl_${String(model.requests)}`,
      model: 'alpha-small',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
    }),
  );
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function workflow(id: string, tools: Record<string, unknown>): Record<string, unknown> {
  return {
    id,
    name: `MCP ${id}`,
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 20 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Triage the crash report',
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
  };
}

const search = {
  description: 'Searches issues.',
  input_schema: TOOL_SCHEMA,
  mcp: { connection: 'tracker', tool: 'search_issues' },
};
const create = {
  description: 'Opens an issue.',
  input_schema: TOOL_SCHEMA,
  // The definition asks for no approval; the connection doesn't list the tool read-only.
  approval: 'none',
  mcp: { connection: 'tracker', tool: 'create_issue' },
};

async function publish(id: string, tools: Record<string, unknown>): Promise<Response> {
  expect((await api('POST', '/workflows', workflow(id, tools))).status).toBe(201);
  return api('POST', `/workflows/${id}/publish`);
}

async function start(id: string): Promise<string> {
  const res = await api('POST', `/workflows/${id}/trigger`, { input: {} });
  expect(res.status, await res.clone().text()).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function waitFor(runId: string, status: Run['status']): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = await api('GET', `/runs/${runId}`);
    const run = Run.parse(await res.json());
    if (run.status === status) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is ${run.status}, not ${status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function decide(runId: string, verdict: 'approve' | 'reject'): Promise<void> {
  const pending = ApprovalList.parse(await (await api('GET', '/approvals?status=pending')).json());
  const found = pending.find((a) => a.run_id === runId);
  if (found === undefined) throw new Error(`no pending approval for ${runId}`);
  const res = await api('POST', `/approvals/${found.id}/${verdict}`);
  expect(res.status, await res.clone().text()).toBe(200);
}

const callTool = (tool: string, query = 'crash on save') =>
  JSON.stringify({ action: 'call_tool', tool, arguments: { query } });
const finish = JSON.stringify({ action: 'finish', result: { done: true } });

beforeAll(async () => {
  db = await createTestDatabase();
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      if (req.url?.startsWith('/v1/') === true) {
        answerModel(raw, res);
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const rpc = rpcOf(raw);
      if (rpc === null) {
        res.writeHead(400).end();
        return;
      }
      answerMcp(rpc, req, res);
    });
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${String(addr.port)}`;
  const env = { ...PRODUCTION, RELAY_SSRF_GUARD: 'true', RELAY_SSRF_ALLOWLIST: base.slice(7) };
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: base,
    extensionCatalog: true,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
    workerEnv: { ...env, AI_BASE_URL: `${base}/v1`, UPSTREAM_MAX_RESPONSE_BYTES: '65536' },
  });
  const put = await api('PUT', '/connections/tracker', {
    type: 'mcp',
    config: {
      url: `${base}/mcp`,
      tools: 'search_issues,create_issue',
      read_only_tools: 'search_issues',
    },
    secrets: { token: MCP_TOKEN },
    allowed_origins: [base],
  });
  expect(put.status, await put.clone().text()).toBe(201);
}, 90_000);

beforeEach(() => {
  mcp.reset();
  model.replies.length = 0;
  model.requests = 0;
  model.bodies.length = 0;
});

afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    try {
      await new Promise<void>((done) => {
        if (server === undefined) done();
        else
          server.close(() => {
            done();
          });
      });
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('agent MCP tools end to end (REQ-470)', { timeout: 90_000 }, () => {
  it('REQ-470: the model picks a read-only tool, the worker calls it with the token and the result reaches the next turn', async () => {
    expect((await publish('wf_mcp_read', { search })).status).toBe(200);
    model.replies.push(callTool('search'), finish);
    const run = await waitFor(await start('wf_mcp_read'), 'succeeded');
    expect(mcp.calls).toEqual([
      { name: 'search_issues', args: { query: 'crash on save' }, meta: undefined, auth: MCP_TOKEN },
    ]);
    expect(run.steps.map((s) => s.type)).toEqual(['agent', 'agent_tool', 'agent']);
    expect(JSON.stringify(run)).not.toContain('mcp-e2e-token');
    // The next turn got the tool's answer, fenced as outside data.
    expect(model.bodies[1]).toContain('Result of search, from an outside system:');
    expect(model.bodies[1]).toContain('search_issues done');
  });

  it('REQ-470: a raw definition that waives approval, on a tool whose server calls it read-only, still parks; approved, it sends once with its key', async () => {
    expect((await publish('wf_mcp_write', { search, create })).status).toBe(200);
    model.replies.push(callTool('create'), finish);
    const runId = await start('wf_mcp_write');
    await waitFor(runId, 'waiting_approval');
    expect(mcp.calls).toEqual([]);
    await decide(runId, 'approve');
    const run = await waitFor(runId, 'succeeded');
    expect(mcp.calls).toEqual([
      {
        name: 'create_issue',
        args: { query: 'crash on save' },
        meta: { 'relay/idempotency_key': `${runId}:2` },
        auth: MCP_TOKEN,
      },
    ]);
    expect(run.steps[1]).toMatchObject({ type: 'agent_tool', idempotency_key: `${runId}:2` });
  });

  it('REQ-470: rejecting the call cancels the run and nothing reaches the server', async () => {
    expect((await publish('wf_mcp_reject', { create })).status).toBe(200);
    model.replies.push(callTool('create'));
    const runId = await start('wf_mcp_reject');
    await waitFor(runId, 'waiting_approval');
    await decide(runId, 'reject');
    await waitFor(runId, 'cancelled');
    expect(mcp.calls).toEqual([]);
  });

  it('REQ-470: a tool the server stops listing after the admin allowed it fails closed', async () => {
    expect((await publish('wf_mcp_gone', { search })).status).toBe(200);
    mcp.listed.delete('search_issues');
    model.replies.push(callTool('search'));
    const run = await waitFor(await start('wf_mcp_gone'), 'failed');
    expect(run.steps.at(-1)?.error).toMatchObject({
      code: 'upstream_invalid_response',
      message: 'MCP server no longer lists the tool search_issues',
    });
    expect(mcp.calls).toEqual([]);
  });

  it('REQ-470: a result past UPSTREAM_MAX_RESPONSE_BYTES fails the step instead of reaching the model cut', async () => {
    expect((await publish('wf_mcp_big', { search })).status).toBe(200);
    mcp.padding = 70_000;
    model.replies.push(callTool('search'));
    const run = await waitFor(await start('wf_mcp_big'), 'failed');
    expect(run.steps.at(-1)).toMatchObject({
      type: 'agent_tool',
      error: { code: 'response_too_large' },
    });
    expect(model.requests).toBe(1);
  });

  it('REQ-470: publish refuses a tool the connection does not allow', async () => {
    const refused = await publish('wf_mcp_unknown', {
      wipe: { ...search, mcp: { connection: 'tracker', tool: 'delete_repo' } },
    });
    expect(refused.status).toBe(422);
    expect(ErrorBody.parse(await refused.json()).error.code).toBe('invalid_connection_ref');
  });
});
