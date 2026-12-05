import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Run } from '@relay/contract';
import { startGateway, type RunningGateway } from '../../examples/chat-gateway/gateway.js';
import { LOCK_WAIT_MS, startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// The chat example end to end (REQ-624): widget message -> gateway (normalize, discover, forward)
// -> /hooks -> match_input -> order lookup, AI answer or a prompt -> a chat message in the mock
// world. A stub answers the one AI call, so the test needs no model.
const WORKFLOW: unknown = JSON.parse(
  readFileSync(new URL('../../examples/chat-gateway/workflow.json', import.meta.url), 'utf8'),
);
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const PRODUCTION = { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' };

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;
let gateway: RunningGateway | undefined;
let ai: Server | undefined;
let aiCalls = 0;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An OpenAI-compatible stub that always answers {"reply": ...}. */
function startAiStub(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      aiCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cmpl_1',
          model: 'alpha-small',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: '{"reply":"Yes, we ship to Canada."}' },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${String(port)}/v1` });
    });
  });
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function waitForRun(runId: string): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
    if (run.status === 'succeeded' || run.status === 'failed') return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function chat(text: string, session = 's_e2e'): Promise<{ status: number; body: unknown }> {
  if (gateway === undefined) throw new Error('gateway not started');
  const res = await fetch(gateway.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: session, text }),
  });
  return { status: res.status, body: await res.json() };
}

async function chatMessages(): Promise<unknown[]> {
  if (world === undefined) throw new Error('mock world not started');
  const res = await fetch(`${world.url}/admin/ledger?since=0`);
  const page: unknown = await res.json();
  const entries = isRecord(page) && Array.isArray(page['entries']) ? page['entries'] : [];
  return entries
    .filter((e: unknown) => isRecord(e) && e['action'] === 'chat.message')
    .map((e: unknown) => (isRecord(e) && isRecord(e['payload']) ? e['payload']['message'] : null));
}

async function ranRun(text: string): Promise<Run> {
  const sent = await chat(text);
  expect(sent.status).toBe(202);
  const runId = isRecord(sent.body) ? sent.body['run_id'] : undefined;
  if (typeof runId !== 'string') throw new Error(`no run id in ${JSON.stringify(sent.body)}`);
  return waitForRun(runId);
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  const stub = await startAiStub();
  ai = stub.server;
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    extensionCatalog: true,
    // Production turns the demo token off by default (REQ-276); the test drives the api with it.
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
    workerEnv: { ...PRODUCTION, AI_BASE_URL: stub.url },
  });
  expect((await api('POST', '/workflows', WORKFLOW)).status).toBe(201);
  const published = await api('POST', '/workflows/wf_chat_intake/publish');
  expect(published.status, await published.clone().text()).toBe(200);
  gateway = await startGateway(
    {
      relayUrl: stack.url,
      token: STACK_TOKEN,
      workflowId: 'wf_chat_intake',
      hookSecret: 'chat-intake-hook-secret-change-me',
    },
    0,
  );
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    await gateway?.stop();
    await new Promise<void>((done) => {
      if (ai === undefined) done();
      else
        ai.close(() => {
          done();
        });
    });
    await stack?.stop();
  } finally {
    try {
      await world?.stop();
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('chat gateway example', { timeout: 90_000 }, () => {
  it('REQ-624: an order id in the message routes to the lookup, with no AI call', async () => {
    const run = await ranRun('hi, where is ORD_2001 please?');
    expect(run.status).toBe('succeeded');
    expect(run.steps.map((s) => s.node_id)).toEqual(['shape', 'is_order', 'lookup', 'reply_order']);
    expect(aiCalls).toBe(0);
    expect(await chatMessages()).toContainEqual(expect.stringMatching(/^Order ord_2001 is \w+\.$/));
  });

  it('REQ-624: a question routes to the AI answer, and only that branch calls the model', async () => {
    const run = await ranRun('Do you ship to Canada?');
    expect(run.status).toBe('succeeded');
    expect(run.steps.map((s) => s.node_id)).toEqual([
      'shape',
      'is_order',
      'is_question',
      'answer',
      'reply_answer',
    ]);
    expect(aiCalls).toBe(1);
    expect(await chatMessages()).toContain('Yes, we ship to Canada.');
  });

  it('REQ-624: an empty message takes the default route and asks for detail', async () => {
    const run = await ranRun('   ');
    expect(run.steps.map((s) => s.node_id)).toEqual([
      'shape',
      'is_order',
      'is_question',
      'ask_detail',
    ]);
    expect(run.steps[0]?.output).toEqual({ route: 'empty', matched: false, case_index: null });
  });

  it('REQ-624: a malformed widget message stops at the gateway, and Relay refuses an off-schema body', async () => {
    expect((await chat('hello', 'bad session id!')).status).toBe(400);
    const hook = await fetch(`${String(stack?.url)}/hooks/wf_chat_intake`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-secret': 'chat-intake-hook-secret-change-me',
      },
      body: JSON.stringify({ session_id: 's', text: 'hi', extra: true }),
    });
    expect(hook.status).toBe(422);
    expect(ErrorBody.parse(await hook.json()).error.code).toBe('input_invalid');
  });
});
