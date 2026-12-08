import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Run } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, RelayApi } from '../../src/clients/relay-api.js';
import { createRelayToolsService } from '../../src/services/relay-tools-service.js';
import { createRelayMcpServer, TOOL_NAMES } from '../../src/controllers/relay-tools.js';

const MARKER = 'PLANTED-MARKER-7f3a';
const T = '2026-12-08T00:00:00.000Z';

function run(over: { run_id?: string; status?: Run['status'] } = {}): Run {
  // Parsed through the contract, so the fixture is a real api answer, payloads included.
  return Run.parse({
    run_id: over.run_id ?? 'run_1',
    workflow_id: 'wf_refund',
    workflow_name: 'Refunds',
    status: over.status ?? 'waiting_approval',
    trigger_type: 'manual',
    input: { note: MARKER },
    error: null,
    current_node_id: 'gate',
    steps_executed: 2,
    max_steps: 10,
    ai_tokens_used: 12,
    cancel_requested_at: null,
    created_at: T,
    started_at: T,
    finished_at: null,
    duration_ms: null,
    definition: {
      id: 'wf_refund',
      name: 'Refunds',
      trigger: { type: 'manual' },
      entry: 'classify',
      limits: { max_steps: 10 },
      nodes: [{ id: 'classify', type: 'notify', params: { message: MARKER }, next: null }],
    },
    steps: [
      {
        step_seq: 1,
        node_id: 'classify',
        type: 'ai',
        status: 'succeeded',
        attempt: 1,
        input: { text: MARKER },
        output: { label: MARKER },
        error: null,
        attempts: [],
        tokens: null,
        idempotency_key: null,
        approval_id: null,
        next_attempt_at: null,
        resume_at: null,
        started_at: T,
        finished_at: T,
        duration_ms: 3,
      },
    ],
  });
}

const ok = <T>(value: T): ApiResult<T> => ({ ok: true, value });

function fakeApi(over: Partial<RelayApi> = {}): RelayApi & {
  calls: string[];
  inputs: unknown[];
} {
  const calls: string[] = [];
  const inputs: unknown[] = [];
  return {
    calls,
    inputs,
    listWorkflows: vi.fn(() => {
      calls.push('list');
      return Promise.resolve(
        ok([
          {
            id: 'wf_refund',
            name: 'Refunds',
            description: null,
            status: 'published' as const,
            trigger_type: 'manual',
            created_at: T,
            updated_at: T,
            published_at: T,
          },
          {
            id: 'wf_draft',
            name: 'Draft',
            description: null,
            status: 'draft' as const,
            trigger_type: 'manual',
            created_at: T,
            updated_at: T,
            published_at: null,
          },
          {
            id: 'wf_other',
            name: 'Other',
            description: null,
            status: 'published' as const,
            trigger_type: 'webhook',
            created_at: T,
            updated_at: T,
            published_at: T,
          },
        ]),
      );
    }),
    startRun: vi.fn((id: string, input: unknown) => {
      calls.push(`start ${id}`);
      inputs.push(input);
      return Promise.resolve(
        ok({ run_id: `run_${String(calls.length)}`, status: 'queued' as const }),
      );
    }),
    getRun: vi.fn((id: string) => {
      calls.push(`get ${id}`);
      return Promise.resolve(ok(run({ run_id: id })));
    }),
    cancelRun: vi.fn((id: string) => {
      calls.push(`cancel ${id}`);
      return Promise.resolve(
        ok({ run_id: id, status: 'cancelled' as const, cancel_requested_at: null }),
      );
    }),
    ...over,
  };
}

let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function connect(
  api: RelayApi,
  opts: { allowlist?: string[]; consoleUrl?: string } = {},
): Promise<Client> {
  const tools = createRelayToolsService({
    api,
    consoleUrl: opts.consoleUrl,
    workflowAllowlist: opts.allowlist ?? [],
  });
  const server = createRelayMcpServer(tools, '0.0.0');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const res = await c.callTool({ name, arguments: args });
  return { isError: res.isError === true, data: res.structuredContent, text: JSON.stringify(res) };
};

describe('Relay MCP tools (REQ-131..135)', () => {
  it('REQ-130, REQ-132: offers exactly four tools, none of which can approve or reject', async () => {
    const c = await connect(fakeApi());
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) expect(t.name).not.toMatch(/approv|reject|decide/i);
    expect(tools.find((t) => t.name === 'get_run')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'cancel_run')?.annotations?.destructiveHint).toBe(true);
  });

  it('REQ-131: list_workflows returns only published workflows, narrowed by the allowlist', async () => {
    const all = await call(await connect(fakeApi()), 'list_workflows');
    expect(all).toMatchObject({
      isError: false,
      data: {
        result: [
          { id: 'wf_refund', name: 'Refunds', trigger_type: 'manual' },
          { id: 'wf_other', name: 'Other', trigger_type: 'webhook' },
        ],
      },
    });
    await client?.close();
    const narrowed = await call(
      await connect(fakeApi(), { allowlist: ['wf_other'] }),
      'list_workflows',
    );
    expect(narrowed.data).toEqual({
      result: [{ id: 'wf_other', name: 'Other', trigger_type: 'webhook' }],
    });
  });

  it('REQ-135: start_run says a repeat starts a second run, and two calls start two runs', async () => {
    const api = fakeApi();
    const c = await connect(api);
    const desc = (await c.listTools()).tools.find((t) => t.name === 'start_run')?.description ?? '';
    expect(desc).toMatch(/starts a second run/);
    const first = await call(c, 'start_run', { workflow_id: 'wf_refund', input: { amount: 5 } });
    const second = await call(c, 'start_run', { workflow_id: 'wf_refund', input: { amount: 5 } });
    expect(first.data).toEqual({ result: { run_id: 'run_1' } });
    expect(second.data).toEqual({ result: { run_id: 'run_2' } });
    expect(api.calls).toEqual(['start wf_refund', 'start wf_refund']);
    expect(api.inputs).toEqual([{ amount: 5 }, { amount: 5 }]);
  });

  it('REQ-133: get_run returns ids and statuses only, never the planted payload, plus the console link', async () => {
    const c = await connect(fakeApi(), { consoleUrl: 'https://relay.example.com/console/' });
    const got = await call(c, 'get_run', { run_id: 'run_42' });
    expect(got.data).toEqual({
      result: {
        run_id: 'run_42',
        workflow_id: 'wf_refund',
        status: 'waiting_approval',
        error_code: null,
        steps: [{ node_id: 'classify', type: 'ai', status: 'succeeded' }],
        approve_in_console: 'https://relay.example.com/console/#/runs/run_42',
      },
    });
    expect(got.text).not.toContain(MARKER);
  });

  it('REQ-133: no console link without RELAY_CONSOLE_URL or once the run left the gate', async () => {
    const noUrl = await call(await connect(fakeApi()), 'get_run', { run_id: 'run_1' });
    expect(noUrl.data).not.toHaveProperty('result.approve_in_console');
    await client?.close();
    const done = fakeApi({ getRun: () => Promise.resolve(ok(run({ status: 'succeeded' }))) });
    const ended = await call(await connect(done, { consoleUrl: 'https://c.test/' }), 'get_run', {
      run_id: 'run_1',
    });
    expect(ended.data).not.toHaveProperty('result.approve_in_console');
  });

  it('REQ-131: a bad id is refused before any api call', async () => {
    const api = fakeApi();
    const c = await connect(api);
    for (const [name, args] of [
      ['get_run', { run_id: '../approvals/apr_1/approve?' }],
      ['cancel_run', { run_id: '%2e%2e/approvals/apr_1/approve' }],
      ['start_run', { workflow_id: 'wf#1' }],
      ['get_run', { run_id: 'x'.repeat(65) }],
      ['get_run', {}],
    ] as const) {
      const res = await c
        .callTool({ name, arguments: args })
        .catch((e: unknown) => ({ isError: true, e }));
      expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(api.calls).toEqual([]);
  });

  it('REQ-131: an api refusal comes back as a tool error with its code', async () => {
    const api = fakeApi({
      cancelRun: () =>
        Promise.resolve({ ok: false, code: 'run_not_cancellable', message: 'Run already ended' }),
    });
    const res = await call(await connect(api), 'cancel_run', { run_id: 'run_1' });
    expect(res).toMatchObject({
      isError: true,
      data: { error: { code: 'run_not_cancellable', message: 'Run already ended' } },
    });
  });

  it("REQ-131, REQ-471: with an allowlist, start_run refuses without a call, and get_run and cancel_run answer another workflow's run as missing", async () => {
    const api = fakeApi();
    const c = await connect(api, { allowlist: ['wf_other'] });
    expect(await call(c, 'start_run', { workflow_id: 'wf_refund' })).toMatchObject({
      isError: true,
      data: { error: { code: 'not_allowed' } },
    });
    // Answered like a missing run, so the server doesn't confirm ids from other workflows.
    expect(await call(c, 'get_run', { run_id: 'run_1' })).toMatchObject({
      isError: true,
      data: { error: { code: 'not_found', message: 'Run run_1 not found' } },
    });
    const cancel = await call(c, 'cancel_run', { run_id: 'run_1' });
    expect(cancel).toMatchObject({ isError: true, data: { error: { code: 'not_found' } } });
    expect(cancel.text).not.toContain(MARKER);
    expect(api.calls).toEqual(['get run_1', 'get run_1']);
  });

  it('REQ-131: cancel_run cancels a run on the allowlist', async () => {
    const api = fakeApi();
    const c = await connect(api, { allowlist: ['wf_refund'] });
    expect((await call(c, 'cancel_run', { run_id: 'run_7' })).data).toEqual({
      result: { run_id: 'run_7', status: 'cancelled' },
    });
    expect(api.calls).toEqual(['get run_7', 'cancel run_7']);
  });
});
