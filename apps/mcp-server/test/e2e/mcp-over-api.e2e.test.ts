import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ApprovalList, ProductionRunList, Run } from '@relay/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LOCK_WAIT_MS,
  startMockWorld,
  type MockWorld,
} from '../../../../test/harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from '../../../../test/e2e/support/in-process-stack.js';
import { createRelayApi } from '../../src/clients/relay-api.js';
import { createRelayToolsService } from '../../src/services/relay-tools-service.js';
import { createRelayMcpServer } from '../../src/controllers/relay-tools.js';

// REQ-132, REQ-135, REQ-471: the MCP server against the real api and worker on the production
// profile, holding a REQ-212 key with only the three scopes it needs. A run that reaches its gate
// stays there whatever the tools do, and the key itself can't approve it either.
const MARKER = 'MCP-MARKER-4b1d9e';
const PRODUCTION = { RELAY_PROFILE: 'production' };
const DEMO = { authorization: `Bearer ${STACK_TOKEN}` };

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;
let client: Client | undefined;
let apiKey = '';

async function demo(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? DEMO : { ...DEMO, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function tool(name: string, args: Record<string, unknown> = {}) {
  if (client === undefined) throw new Error('client not connected');
  const res = await client.callTool({ name, arguments: args });
  return { isError: res.isError === true, data: res.structuredContent, text: JSON.stringify(res) };
}

function runIdOf(data: unknown): string {
  const result: unknown =
    typeof data === 'object' && data !== null ? Reflect.get(data, 'result') : undefined;
  const id: unknown =
    typeof result === 'object' && result !== null ? Reflect.get(result, 'run_id') : undefined;
  if (typeof id !== 'string') throw new Error('start_run gave no run_id');
  return id;
}

async function statusOf(runId: string): Promise<Run['status']> {
  return Run.parse(await (await demo('GET', `/runs/${runId}`)).json()).status;
}

async function waitFor(runId: string, status: Run['status']): Promise<void> {
  const deadline = Date.now() + 30_000;
  while ((await statusOf(runId)) !== status) {
    if (Date.now() > deadline) throw new Error(`run ${runId} never reached ${status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
    workerEnv: PRODUCTION,
  });
  const minted = await demo('POST', '/api-keys', {
    name: 'mcp server',
    scopes: ['workflows:read', 'runs:read', 'runs:write'],
  });
  expect(minted.status).toBe(201);
  const body: unknown = await minted.json();
  const key: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'key') : undefined;
  if (typeof key !== 'string') throw new Error('no key minted');
  apiKey = key;
  for (const id of ['wf_mcp_gate', 'wf_mcp_hidden']) {
    expect(
      (
        await demo('POST', '/workflows', {
          id,
          name: id,
          trigger: { type: 'manual' },
          entry: 'gate',
          limits: { max_steps: 5 },
          nodes: [
            {
              id: 'gate',
              type: 'approval',
              params: { message: 'Refund {{trigger.body.order_id}}' },
              next: 'tell',
            },
            {
              id: 'tell',
              type: 'notify',
              params: {
                channel: 'email',
                to: 'ops@example.com',
                subject: 'Refunded',
                message: 'Done',
              },
              next: null,
            },
          ],
        })
      ).status,
    ).toBe(201);
    expect((await demo('POST', `/workflows/${id}/publish`)).status).toBe(200);
  }
  const tools = createRelayToolsService({
    api: createRelayApi({ baseUrl: stack.url, apiKey, timeoutMs: 5_000 }),
    consoleUrl: 'https://relay.example.com/console/',
    workflowAllowlist: ['wf_mcp_gate'],
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createRelayMcpServer(tools, '0.0.0').connect(a);
  client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(b);
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    await client?.close();
    await stack?.stop();
  } finally {
    try {
      await world?.stop();
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe(
  'MCP server over the real api with a scoped API key (REQ-471)',
  { timeout: 90_000 },
  () => {
    it("REQ-132: a run that reaches its gate stays there through every tool, and the key can't approve it", async () => {
      const started = await tool('start_run', {
        workflow_id: 'wf_mcp_gate',
        input: { order_id: 'ord_1', note: MARKER },
      });
      expect(started.isError).toBe(false);
      const runId = runIdOf(started.data);
      await waitFor(runId, 'waiting_approval');

      const listed = await tool('list_workflows');
      expect(listed.data).toEqual({
        result: [{ id: 'wf_mcp_gate', name: 'wf_mcp_gate', trigger_type: 'manual' }],
      });
      const read = await tool('get_run', { run_id: runId });
      expect(read.data).toMatchObject({
        result: {
          run_id: runId,
          status: 'waiting_approval',
          approve_in_console: `https://relay.example.com/console/#/runs/${runId}`,
        },
      });
      expect(read.text).not.toContain(MARKER);
      const again = await tool('start_run', {
        workflow_id: 'wf_mcp_gate',
        input: { order_id: 'ord_1' },
      });
      await waitFor(runIdOf(again.data), 'waiting_approval');
      expect(await statusOf(runId)).toBe('waiting_approval');
      // REQ-133: no tool result carries the planted input.
      for (const r of [started, listed, read, again]) expect(r.text).not.toContain(MARKER);

      // Used directly, the key the server holds still can't decide the gate.
      const approvals = ApprovalList.parse(
        await (await demo('GET', '/approvals?status=pending')).json(),
      );
      const pending = approvals.find((p) => p.run_id === runId);
      if (pending === undefined) throw new Error('no pending approval');
      const direct = await fetch(`${stack?.url ?? ''}/approvals/${pending.id}/approve`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(direct.status).toBe(403);
      expect(await direct.json()).toMatchObject({ error: { code: 'forbidden' } });
      expect(await statusOf(runId)).toBe('waiting_approval');
    });

    it('REQ-135: two start_run calls with the same input start two runs', async () => {
      const one = runIdOf(
        (await tool('start_run', { workflow_id: 'wf_mcp_gate', input: { order_id: 'ord_2' } }))
          .data,
      );
      const two = runIdOf(
        (await tool('start_run', { workflow_id: 'wf_mcp_gate', input: { order_id: 'ord_2' } }))
          .data,
      );
      expect(one).not.toBe(two);
    });

    it('REQ-131: cancel_run ends a waiting run; a workflow off the allowlist is refused without a run', async () => {
      const runId = runIdOf(
        (await tool('start_run', { workflow_id: 'wf_mcp_gate', input: { order_id: 'ord_3' } }))
          .data,
      );
      await waitFor(runId, 'waiting_approval');
      const cancelled = await tool('cancel_run', { run_id: runId });
      expect(cancelled.isError).toBe(false);
      await waitFor(runId, 'cancelled');
      const again = await tool('cancel_run', { run_id: runId });
      expect(again).toMatchObject({
        isError: true,
        data: { error: { code: 'run_already_terminal' } },
      });

      const hiddenRuns = async (): Promise<string[]> => {
        const res = await demo('GET', '/runs?workflowId=wf_mcp_hidden');
        expect(res.status).toBe(200);
        return ProductionRunList.parse(await res.json()).runs.map((r) => r.run_id);
      };
      const before = await hiddenRuns();
      expect(await tool('start_run', { workflow_id: 'wf_mcp_hidden' })).toMatchObject({
        isError: true,
        data: { error: { code: 'not_allowed' } },
      });
      expect(await hiddenRuns()).toEqual(before);
    });
  },
);
