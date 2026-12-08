// REQ-570 drills: real worker processes killed with SIGKILL around a model call, a real gateway
// process (killed too, in the last drill) over the test database, and an upstream stub that
// counts every paid call. The count is the evidence: a replay must leave it alone, and a gateway
// that dies mid-call must show up in it, not be claimed as free.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Run, TriggerResponse } from '@relay/contract';
import {
  startApiStack,
  STACK_TOKEN,
  type ApiStack,
} from '../../../../test/e2e/support/in-process-stack.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../../../../test/harness/worker-process.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
const CRASH_WORKER = './crash-around-ai-worker.ts';
const GATEWAY = '../../apps/prism-lite/test/support/gateway-process.ts';
const KEY = 'pk_drill_' + 'd'.repeat(32);
const LEASE_MS = 4_000;
const PRODUCTION = { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' };
const GOOD = '{"category":"billing"}';

interface Upstream {
  readonly url: string;
  /** Every paid call, in order: its call phase as the last message shows it. */
  readonly calls: ('first' | 'repair')[];
  /** Answers handed out in order; an empty queue answers GOOD. */
  script: string[];
  /** While set, a call is held until it resolves: the gateway kill drill. */
  hold: Promise<void> | undefined;
  /** Resolves when the next call arrives. */
  nextCall(): Promise<void>;
  close(): Promise<void>;
}

const Chat = z.object({ messages: z.array(z.object({ role: z.string() })) });

async function startUpstream(): Promise<Upstream> {
  let arrived: (() => void) | undefined;
  const state: Omit<Upstream, 'url' | 'close'> & { url: string; server?: Server } = {
    url: '',
    calls: [],
    script: [],
    hold: undefined,
    nextCall: () =>
      new Promise((resolve) => {
        arrived = resolve;
      }),
  };
  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    const body = Chat.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    // Only the repair call carries the model's earlier answer back to it.
    state.calls.push(body.messages.some((m) => m.role === 'assistant') ? 'repair' : 'first');
    arrived?.();
    arrived = undefined;
    if (state.hold !== undefined) await state.hold;
    const content = state.script.shift() ?? GOOD;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'cmpl_drill',
        model: 'alpha-small',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
      }),
    );
  };
  const server = createServer((req, res) => {
    // A call cut off by the gateway kill has nobody to answer.
    answer(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr: AddressInfo | string | null = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  const port = addr.port;
  return Object.assign(state, {
    url: `http://127.0.0.1:${String(port)}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  });
}

let db: PrismDb;
let upstream: Upstream;
let stack: ApiStack | undefined;
let gateway: WorkerProcess;
let gatewayUrl: string;
const running: WorkerProcess[] = [];

const startGateway = async (port = 0): Promise<void> => {
  gateway = spawnWorker(GATEWAY, {
    DATABASE_URL: db.url,
    UPSTREAM_URL: upstream.url,
    PORT: String(port),
  });
  running.push(gateway);
  const line = await gateway.waitFor(isMsg('gateway listening'), 30_000);
  gatewayUrl = String(line['url']);
};

const startWorker = (entry: string, id: string, args: readonly string[] = []): WorkerProcess => {
  const w = spawnWorker(
    entry,
    {
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      DATABASE_URL: db.url,
      WORKER_ID: id,
      WORKER_LEASE_MS: String(LEASE_MS),
      WORKER_HEARTBEAT_MS: '1000',
      WORKER_POLL_MS: '100',
      // Long enough that the gateway restart in the last drill fits inside the step's retries.
      RETRY_BASE_MS: '1000',
      RETRY_CAP_MS: '3000',
      AI_PROVIDER: 'prism',
      AI_BASE_URL: `${gatewayUrl}/v1`,
      AI_MODEL: 'fast',
      AI_API_KEY: KEY,
      ...PRODUCTION,
      RELAY_AI_GATEWAY: 'true',
    },
    args,
  );
  running.push(w);
  return w;
};

const api = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${stack?.url ?? ''}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${STACK_TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function trigger(): Promise<string> {
  const res = await api('POST', '/workflows/wf_replay_drill/trigger', { input: {} });
  if (res.status !== 202) throw new Error(`trigger answered ${String(res.status)}`);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function waitForEnd(runId: string, timeoutMs = 60_000): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
    if (run.status === 'succeeded' || run.status === 'failed') return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The step's gateway log rows, oldest first; polled, since a row may trail the run's end. */
async function logRows(runId: string, expected: number) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await db.pool.query<{ replayed: boolean; attempts: number; cost: string }>(
      `SELECT replayed, attempts, cost_micros::text AS cost FROM prism.requests
       WHERE idempotency_key = $1 ORDER BY created_at, id`,
      [`${runId}:1`],
    );
    if (res.rows.length >= expected || Date.now() > deadline) return res.rows;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Crashes a worker around its first or second model call, then lets `resumers` workers finish. */
async function crashAndResume(
  runId: string,
  crash: readonly [string, 'after' | 'before'],
  resumers: number,
  name: string,
): Promise<{ run: Run; reclaimers: number }> {
  const crashed = startWorker(CRASH_WORKER, `${name}-crash`, crash);
  const landed = await crashed.waitFor(isMsg('crashing around ai call'), 30_000);
  expect(landed['key']).toBe(`${runId}:1`);
  expect(await crashed.ended()).toEqual({ code: null, signal: 'SIGKILL' });
  const resumed = Array.from({ length: resumers }, (_, i) =>
    startWorker(PRODUCT_WORKER, `${name}-resume-${String(i + 1)}`),
  );
  try {
    const run = await waitForEnd(runId, 45_000);
    const reclaimers = resumed.filter((w) =>
      w.lines.some(isMsg('run claimed', { run_id: runId, reclaimed: true })),
    ).length;
    return { run, reclaimers };
  } finally {
    // A worker left polling would claim the next drill's run.
    await Promise.all(resumed.map((w) => w.kill()));
  }
}

beforeAll(async () => {
  db = await createPrismDb();
  await db.seedKey(KEY);
  upstream = await startUpstream();
  await startGateway();
  stack = await startApiStack({
    databaseUrl: db.url,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
  });
  const created = await api('POST', '/workflows', {
    id: 'wf_replay_drill',
    name: 'wf_replay_drill',
    trigger: { type: 'manual' },
    entry: 'classify',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'classify',
        type: 'ai',
        params: {
          prompt: 'Classify this ticket',
          output_schema: {
            type: 'object',
            properties: { category: { type: 'string', enum: ['billing', 'shipping'] } },
            required: ['category'],
          },
        },
        next: null,
      },
    ],
  });
  expect(created.status, await created.text()).toBe(201);
  expect((await api('POST', '/workflows/wf_replay_drill/publish')).status).toBe(200);
}, 120_000);

afterAll(async () => {
  await Promise.allSettled(running.map((w) => w.kill()));
  // Each one exists only if beforeAll got that far.
  const steps = [() => stack?.stop(), () => upstream.close(), () => db.drop()];
  for (const step of steps) {
    try {
      await step();
    } catch {
      // Not started: beforeAll stopped before it.
    }
  }
}, 60_000);

describe('answer replay drills (REQ-570)', () => {
  it('REQ-570: a worker killed after the answer, reclaimed by one of two workers, pays the provider once', async () => {
    upstream.calls.length = 0;
    upstream.script = [];
    const runId = await trigger();
    const { run, reclaimers } = await crashAndResume(runId, ['1', 'after'], 2, 'after');
    expect(run.status).toBe('succeeded');
    expect(reclaimers).toBe(1);
    expect(upstream.calls).toEqual(['first']);
    const rows = await logRows(runId, 2);
    expect(rows.map((r) => [r.replayed, r.attempts, r.cost === '0'])).toEqual([
      [false, 1, false],
      [true, 0, true],
    ]);
  }, 120_000);

  it('REQ-570: a worker killed before the repair replays only the first call and pays for the repair', async () => {
    upstream.calls.length = 0;
    upstream.script = ['not json'];
    const runId = await trigger();
    const { run } = await crashAndResume(runId, ['2', 'before'], 1, 'repair');
    expect(run.status).toBe('succeeded');
    // The first answer was paid once and replayed; only the repair went upstream after the crash.
    expect(upstream.calls).toEqual(['first', 'repair']);
    expect((await logRows(runId, 3)).map((r) => r.replayed)).toEqual([false, true, false]);
  }, 120_000);

  it('REQ-570: a gateway killed mid-call stored nothing, so the retry pays again and the count says 2', async () => {
    upstream.calls.length = 0;
    upstream.script = [];
    let release: () => void = () => undefined;
    upstream.hold = new Promise((resolve) => {
      release = resolve;
    });
    const port = new URL(gatewayUrl).port;
    const worker = startWorker(PRODUCT_WORKER, 'gateway-kill');
    let run: Run;
    let runId: string;
    try {
      const arrived = upstream.nextCall();
      runId = await trigger();
      await arrived;
      await gateway.kill();
      upstream.hold = undefined;
      release();
      await startGateway(Number(port));
      run = await waitForEnd(runId, 45_000);
    } finally {
      upstream.hold = undefined;
      release();
      await worker.kill();
    }
    expect(run.status).toBe('succeeded');
    // Counted, not claimed as zero: the provider answered twice for one step.
    expect(upstream.calls).toEqual(['first', 'first']);
    // The killed gateway never wrote its row; the paid retry did.
    const rows = await logRows(runId, 1);
    expect(rows.map((r) => [r.replayed, r.attempts, r.cost === '0'])).toEqual([[false, 1, false]]);
  }, 120_000);
});
