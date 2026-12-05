import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Run, TriggerResponse } from '@relay/contract';
import { LOCK_WAIT_MS, startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// The product worker, built by composeWorker from its own env, runs a code step only when it
// passes the extension catalog to its executors (REQ-497, issue #324). The unit tests prove the
// gating; this proves the wiring.

const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function waitForEnd(runId: string): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    extensionCatalog: true,
  });
  const definition = {
    id: 'wf_code_compose',
    name: 'Code step through composeWorker',
    trigger: { type: 'manual' },
    entry: 'count',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'count',
        type: 'code',
        params: {
          language: 'typescript',
          input: { items: '{{trigger.body.items}}' },
          output_schema: {
            type: 'object',
            properties: { total: { type: 'integer' } },
            required: ['total'],
          },
          source: 'return { total: (input.items as number[]).length };',
        },
        next: null,
      },
    ],
  };
  const created = await api('POST', '/workflows', definition);
  expect(created.status, await created.clone().text()).toBe(201);
  const published = await api('POST', '/workflows/wf_code_compose/publish');
  expect(published.status, await published.clone().text()).toBe(200);
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    try {
      await world?.stop();
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('code step through the composed worker', { timeout: 60_000 }, () => {
  it('REQ-497: with RELAY_EXT_CATALOG on, composeWorker registers the code executor and the step runs', async () => {
    const res = await api('POST', '/workflows/wf_code_compose/trigger', {
      input: { items: [1, 2, 3] },
    });
    expect(res.status).toBe(202);
    const run = await waitForEnd(TriggerResponse.parse(await res.json()).run_id);
    expect(run.status).toBe('succeeded');
    expect(run.steps.find((s) => s.node_id === 'count')?.output).toEqual({ total: 3 });
  });
});
