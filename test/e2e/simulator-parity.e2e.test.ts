import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import net from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ApprovalList,
  JsonObject,
  Run,
  SimulationEvent,
  TriggerResponse,
  WorkflowDefinition,
} from '@relay/contract';
import { loadCatalog } from '@relay/engine';
import { simulate, synthesize } from '../../packages/sandbox/src/index.js';
import { LOCK_WAIT_MS, startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// REQ-339: the simulator and a real graded run (product worker, Postgres, the pack's mock world)
// agree on node path, terminal status and steps_executed for every seed, and a simulation leaves
// no row and no mock-world side effect behind. Both sides take AI answers from one fake: a cell's
// scripted answer, else `synthesize(output_schema)`, the function the simulator itself falls back
// on, so the two fakes can't drift apart.
const seedFile = JsonObject.parse(
  JSON.parse(readFileSync(new URL('../../pack/data/seed_workflows.json', import.meta.url), 'utf8')),
)['workflows'];
const SEEDS: readonly unknown[] = Array.isArray(seedFile) ? seedFile : [];
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const ISOLATED_TABLES = ['runs', 'jobs', 'steps', 'approvals', 'run_events', 'audit_events'];
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

interface Cell {
  readonly name: string;
  readonly workflow: string;
  readonly body: Record<string, unknown>;
  /** Per AI node; the schema-synthesised answer when absent. */
  readonly ai?: Readonly<Record<string, unknown>>;
  /** Per approval node; approve when absent, as the simulator defaults. */
  readonly approvals?: Readonly<Record<string, 'approve' | 'reject'>>;
}

const TICKET = { order_id: 'ord_2002', customer_email: 'arjun@example.com', message: 'Refund it' };
const answer = (category: string) => ({ category, priority: 'high', summary: 'parity check' });

// The parity matrix. Seeds hold only pack nodes, so each compares against a graded-profile run.
const MATRIX: readonly Cell[] = [
  { name: 'triage, synthesised answer', workflow: 'wf_support_triage', body: TICKET },
  {
    name: 'triage, complaint',
    workflow: 'wf_support_triage',
    body: TICKET,
    ai: { classify: answer('complaint') },
  },
  {
    name: 'triage, refund approved',
    workflow: 'wf_support_triage',
    body: TICKET,
    ai: { classify: answer('refund_request') },
  },
  {
    name: 'triage, refund rejected',
    workflow: 'wf_support_triage',
    body: TICKET,
    ai: { classify: answer('refund_request') },
    approvals: { refund_gate: 'reject' },
  },
  {
    name: 'expense, large approved',
    workflow: 'wf_expense_approval',
    body: { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Conference' },
  },
  {
    name: 'expense, large rejected',
    workflow: 'wf_expense_approval',
    body: { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Conference' },
    approvals: { finance_gate: 'reject' },
  },
  {
    name: 'expense, small',
    workflow: 'wf_expense_approval',
    body: { employee_email: 'dev2@example.com', amount_usd: 40, description: 'Team lunch' },
  },
  {
    name: 'slow fulfillment',
    workflow: 'wf_slow_fulfillment',
    body: { order_id: 'ord_2003', customer_email: 'lena@example.com' },
  },
  { name: 'runaway, step cap', workflow: 'wf_runaway', body: {} },
];

function seed(id: string): WorkflowDefinition {
  const found: unknown = SEEDS.find((w) => JsonObject.parse(w)['id'] === id);
  if (found === undefined) throw new Error(`no seed ${id}`);
  return WorkflowDefinition.parse(found);
}

/** The one fake both sides answer from. */
function modelAnswer(cell: Cell, nodeId: string): unknown {
  const scripted = cell.ai?.[nodeId];
  if (scripted !== undefined) return scripted;
  const node = seed(cell.workflow).nodes.find((n) => n.id === nodeId);
  return synthesize(node?.params?.['output_schema']);
}

/** The ai node a worker prompt came from: its fixed text before the first template. */
function aiNodeFor(cell: Cell, prompt: string): string {
  const node = seed(cell.workflow).nodes.find((n) => {
    const text = n.params?.['prompt'];
    return (
      n.type === 'ai' && typeof text === 'string' && prompt.includes(text.split('{{')[0] ?? '')
    );
  });
  if (node === undefined) throw new Error(`no ai node of ${cell.workflow} sent this prompt`);
  return node.id;
}

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;
let model: Server | undefined;
let current: Cell | undefined;
let modelCalls = 0;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/** The worker's model (AI_PROVIDER=mock speaks the OpenAI chat API), answering from modelAnswer. */
async function startModel(): Promise<string> {
  const server = createServer((req, res) => {
    void readBody(req)
      .then((raw) => {
        modelCalls += 1;
        const messages = JsonObject.parse(JSON.parse(raw))['messages'];
        const prompt = Array.isArray(messages)
          ? messages.map((m) => String(JsonObject.parse(m)['content'])).join('\n')
          : '';
        if (current === undefined) throw new Error('a model call outside any cell');
        const content = JSON.stringify(modelAnswer(current, aiNodeFor(current, prompt)));
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            model: 'alpha-small',
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
          }),
        );
      })
      // A 500 fails the run's AI step visibly instead of leaving the worker waiting on a socket.
      .catch((err: unknown) => {
        res.writeHead(500).end(String(err));
      });
  });
  model = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('model did not bind');
  return `http://127.0.0.1:${String(address.port)}/v1`;
}

function base(): string {
  if (stack === undefined) throw new Error('stack not started');
  return stack.url;
}

async function trigger(cell: Cell): Promise<string> {
  const definition = seed(cell.workflow);
  const secret = definition.trigger.type === 'webhook' ? definition.trigger.secret : undefined;
  const res =
    secret === undefined
      ? await fetch(`${base()}/workflows/${cell.workflow}/trigger`, {
          method: 'POST',
          headers: JSON_AUTH,
          body: JSON.stringify({ input: cell.body }),
        })
      : await fetch(`${base()}/hooks/${cell.workflow}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-relay-secret': secret },
          body: JSON.stringify(cell.body),
        });
  expect(res.status, await res.clone().text()).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function readRun(runId: string): Promise<Run> {
  const res = await fetch(`${base()}/runs/${runId}`, { headers: AUTH });
  expect(res.status).toBe(200);
  return Run.parse(await res.json());
}

/** Drives a real run to its end, deciding each gate as the cell scripts it. */
async function realRun(cell: Cell): Promise<Run> {
  const runId = await trigger(cell);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const run = await readRun(runId);
    if (TERMINAL.has(run.status)) return run;
    if (run.status === 'waiting_approval') {
      const listed = await fetch(`${base()}/approvals?status=pending`, { headers: AUTH });
      const pending = ApprovalList.parse(await listed.json()).find((a) => a.run_id === runId);
      const gate = run.current_node_id ?? '';
      if (pending !== undefined) {
        const decision = cell.approvals?.[gate] ?? 'approve';
        const res = await fetch(`${base()}/approvals/${pending.id}/${decision}`, {
          method: 'POST',
          headers: AUTH,
        });
        expect(res.status).toBe(200);
      }
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function simulateCell(cell: Cell) {
  const aiNodes = seed(cell.workflow).nodes.filter((n) => n.type === 'ai');
  const res = await fetch(`${base()}/sandbox/simulate`, {
    method: 'POST',
    headers: JSON_AUTH,
    body: JSON.stringify({
      definition: seed(cell.workflow),
      trigger: { body: cell.body },
      // A synthesised cell sends no fixture, so the simulator's own fallback answers.
      ai: Object.fromEntries(
        aiNodes.flatMap((n) =>
          cell.ai?.[n.id] === undefined ? [] : [[n.id, { answer: modelAnswer(cell, n.id) }]],
        ),
      ),
      approvals: cell.approvals ?? {},
    }),
  });
  expect(res.status).toBe(200);
  return (await res.text())
    .trimEnd()
    .split('\n')
    .map((line) => SimulationEvent.parse(JSON.parse(line)));
}

/**
 * The nodes a simulation visited, one per step as the run's steps table has them. Retries are
 * attempts of one seq. A gate shows as an approval event, followed by its step only when
 * approved, so the approval stands for the step and a repeat of it right after is dropped (D-780).
 */
function simulatedPath(events: readonly SimulationEvent[]): string[] {
  const visits: { readonly node: string; readonly seq?: number }[] = [];
  for (const e of events) {
    const last = visits.at(-1);
    if (e.type === 'approval') visits.push({ node: e.node_id });
    else if (e.type === 'step' && last?.seq !== e.seq) {
      if (last?.seq === undefined && last?.node === e.node_id) visits.pop();
      visits.push({ node: e.node_id, seq: e.seq });
    }
  }
  return visits.map((v) => v.node);
}

/** The isolation snapshot: row counts in every run table, the ledger and the model's calls. */
async function snapshot() {
  if (db === undefined || world === undefined) throw new Error('stack not started');
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    const rows: Record<string, number> = {};
    for (const table of ISOLATED_TABLES) {
      const { rows: counted } = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM ${client.escapeIdentifier(table)}`,
      );
      rows[table] = Number(counted[0]?.n);
    }
    const ledger: unknown = await (await fetch(`${world.url}/admin/ledger?since=0`)).json();
    return { rows, ledger, modelCalls };
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  const aiBaseUrl = await startModel();
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    workerEnv: { AI_BASE_URL: aiBaseUrl },
  });
}, LOCK_WAIT_MS + 60_000);
afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    try {
      model?.close();
      await world?.stop();
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('simulator parity and isolation (REQ-339)', () => {
  it.each(MATRIX)(
    'REQ-339: $name matches a real graded run and leaves nothing behind',
    async (cell) => {
      await world?.reset();
      current = cell;
      const before = await snapshot();
      const events = await simulateCell(cell);
      expect(await snapshot()).toEqual(before);

      const real = await realRun(cell);
      const end = events.at(-1);
      if (end?.type !== 'end') throw new Error('the simulation has no end event');
      expect({
        path: simulatedPath(events),
        status: end.status,
        steps_executed: end.steps_executed,
      }).toEqual({
        path: [...real.steps].sort((a, b) => a.step_seq - b.step_seq).map((s) => s.node_id),
        status: real.status,
        steps_executed: real.steps_executed,
      });
    },
    90_000,
  );

  it('REQ-339: every cell simulated in this process opens no socket', async () => {
    const catalog = loadCatalog(
      JSON.parse(
        readFileSync(new URL('../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
      ),
    );
    // fetch, undici and node:http all dial through Socket#connect.
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    try {
      for (const cell of MATRIX) {
        const aiNodes = seed(cell.workflow).nodes.filter((n) => n.type === 'ai');
        const events = await simulate(catalog, {
          definition: seed(cell.workflow),
          triggerBody: cell.body,
          ai: Object.fromEntries(aiNodes.map((n) => [n.id, { answer: modelAnswer(cell, n.id) }])),
          approvals: cell.approvals ?? {},
        });
        expect(events.at(-1)?.type).toBe('end');
      }
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });
});
