import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  loadCatalog,
  parseDefinition,
  planNextStep,
  type AiProvider,
  type GateRow,
  type OutboundRequest,
  type PlannedStep,
  type SideEffectClient,
} from '@relay/engine';
import { workerExecutors } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';

// REQ-545: the product's executor map gives ORDER_ACTION_TOKEN to order_action alone, so no other
// step that calls the mock world can present the refund review tool's credential.

const WORLD = 'http://trustdesk:8095';
const TOKEN = 'order-action-token-'.padEnd(40, 'z');
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const approved: GateRow = {
  approvalId: 'apr_1',
  runId: 'run_1',
  nodeId: 'gate',
  stepSeq: 0,
  status: 'approved',
};

function planned(node: Record<string, unknown>): PlannedStep {
  const parsed = parseDefinition({
    id: 'wf_t',
    name: 't',
    trigger: { type: 'manual' },
    entry: 'n1',
    limits: { max_steps: 5 },
    nodes: [{ id: 'n1', next: null, ...node }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const outcome = planNextStep({
    runId: 'run_1',
    definition: parsed.definition,
    catalog,
    stepsExecuted: 0,
    currentNodeId: 'n1',
    openStep: null,
    scope: { trigger: { body: {} }, nodes: {} },
    stepCeiling: 1000,
    latestGate: approved,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(`unexpected plan ${outcome.kind}`);
  return outcome.planned;
}

const unusedProvider: AiProvider = {
  complete: () => Promise.reject(new Error('no AI step here')),
};

function executorsWith(token: string | undefined) {
  const sent: OutboundRequest[] = [];
  const client: SideEffectClient = {
    send(request) {
      sent.push(request);
      return Promise.resolve({
        status: 200,
        body: {
          status: 'review_opened',
          reference_id: 'rrv_1',
          delivered: true,
          notification_id: 'n',
        },
        replayed: false,
      });
    },
  };
  const config = loadWorkerConfig({
    DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    MOCK_WORLD_URL: WORLD,
    ...(token === undefined ? {} : { ORDER_ACTION_TOKEN: token }),
  });
  return { sent, executors: workerExecutors(config, { client, provider: unusedProvider }) };
}

const ctx = { attempt: 1, signal: new AbortController().signal };

async function sendAll(token: string | undefined): Promise<OutboundRequest[]> {
  const { sent, executors } = executorsWith(token);
  const steps: [keyof typeof executors, Record<string, unknown>][] = [
    [
      'http_request',
      {
        type: 'http_request',
        params: { method: 'POST', url: `${WORLD}/orders/ord_5001/refund`, body: {} },
      },
    ],
    ['notify', { type: 'notify', params: { channel: 'chat', to: '#s', message: 'm' } }],
    ['order_action', { type: 'order_action', params: { action: 'refund', order_id: 'ord_5001' } }],
  ];
  for (const [type, node] of steps) {
    const executor = executors[type];
    if (executor === undefined) throw new Error(`no ${type} executor`);
    await executor.execute(planned(node), ctx);
  }
  return sent;
}

describe('worker executors', () => {
  it('REQ-545: only order_action carries ORDER_ACTION_TOKEN, even to the same world', async () => {
    const sent = await sendAll(TOKEN);
    expect(sent.map((r) => r.headers['authorization'])).toEqual([
      undefined,
      undefined,
      `Bearer ${TOKEN}`,
    ]);
    expect(sent.every((r) => r.url.startsWith(WORLD))).toBe(true);
  });

  it('REQ-545: with ORDER_ACTION_TOKEN unset, order_action sends no credential', async () => {
    const sent = await sendAll(undefined);
    expect(sent.map((r) => r.headers)).toEqual([{}, {}, {}]);
  });

  it('REQ-497: the code executor is registered only when the extension catalog lists code', () => {
    const { executors } = executorsWith(undefined);
    expect(executors['code']).toBeUndefined();
    const config = loadWorkerConfig({
      DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      MOCK_WORLD_URL: WORLD,
    });
    const client: SideEffectClient = { send: () => Promise.reject(new Error('unused')) };
    const deps = { client, provider: unusedProvider };
    expect(workerExecutors(config, { ...deps, extensionNodeTypes: [] })['code']).toBeUndefined();
    expect(
      workerExecutors(config, { ...deps, extensionNodeTypes: ['code'] })['code'],
    ).toBeDefined();
  });

  it('REQ-623: the match_input executor is registered only when the extension catalog lists it', () => {
    const config = loadWorkerConfig({
      DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      MOCK_WORLD_URL: WORLD,
    });
    const client: SideEffectClient = { send: () => Promise.reject(new Error('unused')) };
    const deps = { client, provider: unusedProvider };
    expect(workerExecutors(config, deps)['match_input']).toBeUndefined();
    expect(
      workerExecutors(config, { ...deps, extensionNodeTypes: ['code'] })['match_input'],
    ).toBeUndefined();
    expect(
      workerExecutors(config, { ...deps, extensionNodeTypes: ['code', 'match_input'] })[
        'match_input'
      ],
    ).toBeDefined();
  });

  it('REQ-284: the wait_event executor is registered only when the extension catalog lists it', () => {
    const config = loadWorkerConfig({
      DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      MOCK_WORLD_URL: WORLD,
    });
    const client: SideEffectClient = { send: () => Promise.reject(new Error('unused')) };
    const deps = { client, provider: unusedProvider };
    expect(
      workerExecutors(config, { ...deps, extensionNodeTypes: ['code'] })['wait_event'],
    ).toBeUndefined();
    expect(
      workerExecutors(config, { ...deps, extensionNodeTypes: ['code', 'wait_event'] })[
        'wait_event'
      ],
    ).toBeDefined();
  });

  it('REQ-626: the send_email executor is registered only when the extension catalog lists it', () => {
    const config = loadWorkerConfig({
      DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      MOCK_WORLD_URL: WORLD,
    });
    const client: SideEffectClient = { send: () => Promise.reject(new Error('unused')) };
    const deps = { client, provider: unusedProvider };
    expect(workerExecutors(config, deps)['send_email']).toBeUndefined();
    expect(
      workerExecutors(config, {
        ...deps,
        extensionNodeTypes: ['code', 'match_input', 'send_email'],
      })['send_email'],
    ).toBeDefined();
  });

  it('REQ-494: the call_operation executor is registered only with the catalog listing it and an operation reader', () => {
    const config = loadWorkerConfig({
      DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      MOCK_WORLD_URL: WORLD,
    });
    const client: SideEffectClient = { send: () => Promise.reject(new Error('unused')) };
    const operations = { get: () => Promise.resolve(null) };
    const deps = { client, provider: unusedProvider };
    expect(
      workerExecutors(config, { ...deps, extensionNodeTypes: ['call_operation'] })[
        'call_operation'
      ],
    ).toBeUndefined();
    expect(workerExecutors(config, { ...deps, operations })['call_operation']).toBeUndefined();
    expect(
      workerExecutors(config, { ...deps, operations, extensionNodeTypes: ['call_operation'] })[
        'call_operation'
      ],
    ).toBeDefined();
  });
});
