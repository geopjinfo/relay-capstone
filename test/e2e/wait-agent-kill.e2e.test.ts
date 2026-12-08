import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalList,
  ProductionRunResponse,
  TriggerResponse,
  WaitEventResponse,
} from '@relay/contract';

type Run = ReturnType<typeof ProductionRunResponse.parse>;
import {
  MOCK_WORLD_URL,
  runDuplicationCheck,
  startMockWorld,
  type MockWorld,
} from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../harness/worker-process.js';
import {
  startApiStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type ApiStack,
} from './support/in-process-stack.js';

// kill -9 drills for the two steps that hold a run across worker lifetimes (G6): a wait_event
// step parked on its waitpoint, and an agent's approved tool call. Real worker processes on the
// production profile, the real api, the pack's mock world and its duplication check. The
// in-process lease-loss tests (wait-event.int, agent-step.int) prove the same paths without a
// process boundary; these prove a SIGKILL leaves nothing they rely on behind.
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_AGENT_NODE: 'true',
  // On by default in production; the mock world is loopback, so it has to be allowlisted.
  RELAY_SSRF_GUARD: 'true',
  RELAY_SSRF_ALLOWLIST: new URL(MOCK_WORLD_URL).host,
};
const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
const CRASH_WORKER = './crash-after-call-worker.ts';
const TEST_TIMEOUT_MS = 120_000;

const WAIT_WORKFLOW = {
  id: 'wf_wait_reply_kill',
  name: 'Waits for the customer reply',
  trigger: { type: 'manual' },
  entry: 'ack',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'ack',
      type: 'notify',
      params: {
        channel: 'email',
        to: 'cust1@example.com',
        subject: 'We got your ticket',
        message: 'Ticket {{trigger.body.ticket_id}} is open; reply with a photo.',
      },
      next: 'wait',
    },
    {
      id: 'wait',
      type: 'wait_event',
      params: { event: 'customer.reply', key: '{{trigger.body.ticket_id}}', timeout_seconds: 3600 },
      next: 'thanks',
    },
    {
      id: 'thanks',
      type: 'notify',
      params: {
        channel: 'email',
        to: 'cust1@example.com',
        subject: 'Reply received',
        message: 'Ticket {{trigger.body.ticket_id}}: we got "{{nodes.wait.output.payload.text}}".',
      },
      next: null,
    },
  ],
};

const EMAIL_SCHEMA = {
  type: 'object',
  properties: { to: { type: 'string' }, message: { type: 'string' } },
  required: ['to', 'message'],
  additionalProperties: false,
};

const AGENT_WORKFLOW = {
  id: 'wf_agent_email_kill',
  name: 'Agent that emails the customer',
  trigger: { type: 'manual' },
  entry: 'agent',
  limits: { max_steps: 20 },
  nodes: [
    {
      id: 'agent',
      type: 'agent',
      params: {
        prompt: 'Tell the customer about ticket {{trigger.body.ticket_id}}',
        output_schema: {
          type: 'object',
          properties: { done: { type: 'boolean' } },
          required: ['done'],
          additionalProperties: false,
        },
        tools: {
          email_customer: {
            description: 'Emails the customer.',
            input_schema: EMAIL_SCHEMA,
            // A POST, so the tool call parks on its own approval before it sends (REQ-286).
            request: { method: 'POST', url: `${MOCK_WORLD_URL}/email/send` },
          },
        },
      },
      next: null,
    },
  ],
};

/** An OpenAI-compatible model whose replies the agent drill scripts, in order. */
const model = { replies: new Array<string>(), requests: 0 };

function answerModel(res: ServerResponse): void {
  model.requests += 1;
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

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: ApiStack | undefined;
let modelServer: Server | undefined;
let modelBase = '';
const running: WorkerProcess[] = [];

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function publish(definition: { readonly id: string }): Promise<void> {
  const created = await api('POST', '/workflows', definition);
  expect(created.status, await created.clone().text()).toBe(201);
  const published = await api('POST', `/workflows/${definition.id}/publish`);
  expect(published.status, await published.clone().text()).toBe(200);
}

async function start(workflowId: string, input: Record<string, unknown>): Promise<string> {
  const res = await api('POST', `/workflows/${workflowId}/trigger`, { input });
  expect(res.status, await res.clone().text()).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function poll<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
  // Under the test's budget, so a stalled stage names itself before vitest's timeout does.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const got = await read();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForStatus(runId: string, status: Run['status']): Promise<Run> {
  return poll(`run ${runId} to be ${status}`, async () => {
    const run = ProductionRunResponse.parse(await (await api('GET', `/runs/${runId}`)).json());
    return run.status === status ? run : undefined;
  });
}

function spawn(entry: string, id: string, args: readonly string[] = []): WorkerProcess {
  const w = spawnWorker(
    entry,
    {
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      DATABASE_URL: db?.url ?? '',
      WORKER_ID: id,
      WORKER_LEASE_MS: '4000',
      WORKER_HEARTBEAT_MS: '1000',
      WORKER_POLL_MS: '100',
      MOCK_WORLD_URL,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      AI_BASE_URL: `${modelBase}/v1`,
      ...PRODUCTION,
    },
    args,
  );
  running.push(w);
  return w;
}

function pg(): TestDatabase['pool'] {
  if (db === undefined) throw new Error('no database');
  return db.pool;
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  modelServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.startsWith('/v1/') === true) answerModel(res);
      else res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => modelServer?.listen(0, '127.0.0.1', r));
  const addr = modelServer.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  modelBase = `http://127.0.0.1:${String(addr.port)}`;
  stack = await startApiStack({
    databaseUrl: db.url,
    extensionCatalog: true,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
  });
  await publish(WAIT_WORKFLOW);
  await publish(AGENT_WORKFLOW);
}, TEST_TIMEOUT_MS);
// Each drill owns its workers: one left alive would claim the next drill's run first.
afterEach(async () => {
  await Promise.all(running.splice(0).map((w) => w.kill()));
});
afterAll(async () => {
  await stack?.stop();
  await world?.stop();
  await new Promise<void>((r) => {
    if (modelServer === undefined) r();
    else
      modelServer.close(() => {
        r();
      });
  });
  await db?.drop();
}, STACK_STOP_MS + 10_000);

describe('wait_event under kill -9 (REQ-284)', () => {
  it(
    'REQ-284: a worker killed while the run is parked, and another killed right after the reply email, still end with each email sent once',
    async () => {
      await world?.reset();
      const runId = await start(WAIT_WORKFLOW.id, { ticket_id: 'tkt_7' });

      // First kill: the run is parked on its waitpoint and no worker holds it.
      const parker = spawn(PRODUCT_WORKER, 'wait-parker');
      await poll('the pending waitpoint', async () => {
        const [wp] = (
          await pg().query<{ status: string }>('SELECT status FROM waitpoints WHERE run_id = $1', [
            runId,
          ])
        ).rows;
        return wp?.status === 'pending' ? wp : undefined;
      });
      // Parked means released: the kill below must hit an idle worker, not a lease holder.
      const [job] = (
        await pg().query<{ state: string; lease_owner: string | null }>(
          'SELECT state, lease_owner FROM jobs WHERE run_id = $1',
          [runId],
        )
      ).rows;
      expect(job).toEqual({ state: 'ready', lease_owner: null });
      await parker.kill();

      // The event lands with no worker alive; the waitpoint and the due job carry it.
      const sent = await api('POST', '/wait-events', {
        name: 'customer.reply',
        key: 'tkt_7',
        payload: { text: 'photo attached' },
      });
      expect(sent.status, await sent.clone().text()).toBe(200);
      expect(WaitEventResponse.parse(await sent.json()).delivered).toEqual([
        expect.objectContaining({ run_id: runId }),
      ]);

      // Second kill: the next worker's first send is the reply email; it dies before the result.
      const crashed = spawn(CRASH_WORKER, 'wait-crash', ['1']);
      const line = await crashed.waitFor(isMsg('crashing after call'), 30_000);
      expect(line['url']).toBe(`${MOCK_WORLD_URL}/email/send`);
      expect((await crashed.ended()).signal).toBe('SIGKILL');
      const [dispatching] = (
        await pg().query<{ status: string; idempotency_key: string }>(
          `SELECT status, idempotency_key FROM steps WHERE run_id = $1 AND node_id = 'thanks'`,
          [runId],
        )
      ).rows;
      expect(line['key']).toBe(`${runId}:3`);
      expect(dispatching).toEqual({ status: 'dispatching', idempotency_key: `${runId}:3` });

      spawn(PRODUCT_WORKER, 'wait-resume');
      const run = await waitForStatus(runId, 'succeeded');
      expect(run.steps.map((s) => [s.node_id, s.status])).toEqual([
        ['ack', 'succeeded'],
        ['wait', 'succeeded'],
        ['thanks', 'succeeded'],
      ]);
      const waitpoints = (
        await pg().query<{ status: string; payload: unknown }>(
          'SELECT status, payload FROM waitpoints WHERE run_id = $1',
          [runId],
        )
      ).rows;
      expect(waitpoints).toEqual([{ status: 'received', payload: { text: 'photo attached' } }]);
      const check = await runDuplicationCheck(world?.url);
      expect(check.code, check.output).toBe(0);
      expect(check.executed).toBe(2);
      expect(check.replayed).toBe(1);
      process.stdout.write(`[drill] REQ-284 kill -9 around wait_event: ${check.output.trim()}\n`);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('agent loop under kill -9 (REQ-286)', () => {
  it(
    'REQ-286: a worker killed right after an approved tool call sends is replaced by one that re-sends under the same key, one email',
    async () => {
      await world?.reset();
      model.requests = 0;
      model.replies = [
        JSON.stringify({
          action: 'call_tool',
          tool: 'email_customer',
          arguments: { to: 'cust2@example.com', message: 'Ticket tkt_8 is fixed.' },
        }),
        JSON.stringify({ action: 'finish', result: { done: true } }),
      ];
      const runId = await start(AGENT_WORKFLOW.id, { ticket_id: 'tkt_8' });

      // The tool call parks on its approval with nothing sent; the first send is the email.
      const crashed = spawn(CRASH_WORKER, 'agent-crash', ['1']);
      await waitForStatus(runId, 'waiting_approval');
      const pending = ApprovalList.parse(
        await (await api('GET', '/approvals?status=pending')).json(),
      ).find((a) => a.run_id === runId);
      if (pending === undefined) throw new Error(`no pending approval for ${runId}`);
      const approved = await api('POST', `/approvals/${pending.id}/approve`);
      expect(approved.status, await approved.clone().text()).toBe(200);

      const line = await crashed.waitFor(isMsg('crashing after call'), 30_000);
      expect(line).toMatchObject({ url: `${MOCK_WORLD_URL}/email/send`, key: `${runId}:2` });
      expect((await crashed.ended()).signal).toBe('SIGKILL');
      const [dispatching] = (
        await pg().query<{ node_type: string; status: string }>(
          'SELECT node_type, status FROM steps WHERE run_id = $1 AND step_seq = 2',
          [runId],
        )
      ).rows;
      expect(dispatching).toEqual({ node_type: 'agent_tool', status: 'dispatching' });

      spawn(PRODUCT_WORKER, 'agent-resume');
      await waitForStatus(runId, 'succeeded');
      const steps = (
        await pg().query<{
          node_type: string;
          status: string;
          idempotency_key: string | null;
        }>(
          'SELECT node_type, status, idempotency_key FROM steps WHERE run_id = $1 ORDER BY step_seq',
          [runId],
        )
      ).rows;
      expect(steps.map((s) => [s.node_type, s.status])).toEqual([
        ['agent', 'succeeded'],
        ['agent_tool', 'succeeded'],
        ['agent', 'succeeded'],
      ]);
      expect(steps[1]?.idempotency_key).toBe(`${runId}:2`);
      // One turn before the call and one after: the resume replayed the send, not the turn.
      expect(model.requests).toBe(2);
      const check = await runDuplicationCheck(world?.url);
      expect(check.code, check.output).toBe(0);
      expect(check.executed).toBe(1);
      expect(check.replayed).toBe(1);
      process.stdout.write(`[drill] REQ-286 kill -9 after a tool call: ${check.output.trim()}\n`);
    },
    TEST_TIMEOUT_MS,
  );
});
