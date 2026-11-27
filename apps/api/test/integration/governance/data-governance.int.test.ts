import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../../src/observability/logger.js';
import { startTracing, type Tracing } from '../../../src/observability/tracing.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import {
  LOCK_WAIT_MS,
  startMockWorld,
  type MockWorld,
} from '../../../../../test/harness/mock-world.js';
import {
  isMsg,
  spawnWorker,
  type LogLine,
  type WorkerProcess,
} from '../../../../../test/harness/worker-process.js';

// REQ-080: every sample payload runs through the real api and the product worker, with logs at
// info, tracing on and metrics served, and no payload value, prompt, reply or secret comes out.
const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
const SAMPLES_URL = new URL('../../../../../pack/data/sample_payloads.jsonl', import.meta.url);
const SEEDS_URL = new URL('../../../../../pack/data/seed_workflows.json', import.meta.url);
const TEST_TIMEOUT_MS = 180_000;
// Unique, so a hit can only be the model's reply leaking.
const REPLY_MARKER = 'REPLY-MARKER-4b1f9e';
const AI_KEY = 'k-throwaway-governance-test';

const SAMPLE = z.object({
  id: z.string(),
  workflow: z.string(),
  body: z.record(z.string(), z.unknown()),
});
const SEEDS = z.object({
  workflows: z.array(
    z.object({
      id: z.string(),
      trigger: z.object({ type: z.string(), secret: z.string().optional() }),
      nodes: z.array(z.object({ type: z.string(), params: z.record(z.string(), z.unknown()) })),
    }),
  ),
});
const CHAT = z.object({ messages: z.array(z.object({ content: z.string() })) });
const TRIGGERED = z.object({ run_id: z.string() });

const samples = readFileSync(SAMPLES_URL, 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => SAMPLE.parse(JSON.parse(l)));
const seeds = SEEDS.parse(JSON.parse(readFileSync(SEEDS_URL, 'utf8'))).workflows;

/** Every string in a payload, ids aside: ids are operational (SAD section 7). */
function payloadStrings(body: Record<string, unknown>): string[] {
  return Object.entries(body).flatMap(([key, value]) =>
    typeof value === 'string' && !key.endsWith('_id') ? [value] : [],
  );
}

/** The fixed text of each ai prompt, cut at its first template, so a resolved prompt shows. */
const promptHeads = seeds.flatMap((s) =>
  s.nodes.flatMap((n) => {
    const prompt = n.params['prompt'];
    return n.type === 'ai' && typeof prompt === 'string'
      ? [prompt.split('{{')[0]?.trim() ?? '']
      : [];
  }),
);
const secrets = [
  AI_KEY,
  ...seeds.flatMap((s) => (s.trigger.secret === undefined ? [] : [s.trigger.secret])),
];
const forbidden = [
  ...new Set([...samples.flatMap((s) => payloadStrings(s.body)), ...promptHeads, REPLY_MARKER]),
].filter((v) => v.length >= 4);
// The domain must end in a letter TLD, so pnpm store paths (`api@1.10.0`) in the span
// resource's `process.command_args` don't count.
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i;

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

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return `http://127.0.0.1:${String(port)}`;
}

/** An OpenAI-compatible model that classifies by keyword and always puts the marker in. */
function fakeModel(prompts: string[]): Server {
  return createServer((req, res) => {
    void readBody(req).then((raw) => {
      const content = CHAT.parse(JSON.parse(raw))
        .messages.map((m) => m.content)
        .join('\n');
      prompts.push(content);
      const category = /money back|refund/i.test(content) ? 'refund_request' : 'complaint';
      const reply = JSON.stringify({ category, priority: 'high', summary: REPLY_MARKER });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          model: 'alpha-small',
          choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        }),
      );
    });
  });
}

/** Keeps each OTLP/HTTP export body as text; the exporter sends JSON. */
function fakeCollector(bodies: string[]): Server {
  return createServer((req, res) => {
    void readBody(req).then((raw) => {
      bodies.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
}

let h: ApiHarness;
let world: MockWorld | undefined;
let model: Server;
let collector: Server;
let worker: WorkerProcess | undefined;
let collectorUrl = '';
let apiTracing: Tracing | undefined;
const apiLines: LogLine[] = [];
const prompts: string[] = [];
const exports: string[] = [];

beforeAll(async () => {
  world = await startMockWorld();
  model = fakeModel(prompts);
  collector = fakeCollector(exports);
  collectorUrl = await listen(collector);
  // The api runs in this process, so its tracing starts here, against the same collector.
  apiTracing = startTracing({
    enabled: true,
    endpoint: collectorUrl,
    serviceName: 'relay-api-governance',
  });
  h = await startApi({
    logger: createLogger(
      { level: 'info' },
      {
        write: (chunk: string) => {
          apiLines.push(z.record(z.string(), z.unknown()).parse(JSON.parse(chunk)));
        },
      },
    ),
  });
  await h.seed();
}, LOCK_WAIT_MS + 60_000);
afterAll(async () => {
  await worker?.kill();
  await apiTracing?.shutdown();
  model.close();
  collector.close();
  await world?.stop();
  await h.close();
});

async function trigger(sample: z.infer<typeof SAMPLE>): Promise<string> {
  const seed = seeds.find((s) => s.id === sample.workflow);
  const res =
    seed?.trigger.type === 'webhook'
      ? await h.app.inject({
          method: 'POST',
          url: `/hooks/${sample.workflow}`,
          headers: { 'content-type': 'application/json', 'x-relay-secret': seed.trigger.secret },
          payload: JSON.stringify(sample.body),
        })
      : await h.app.inject({
          method: 'POST',
          url: `/workflows/${sample.workflow}/trigger`,
          headers: { ...AUTH, 'content-type': 'application/json' },
          payload: JSON.stringify({ input: sample.body }),
        });
  expect(res.statusCode, res.body).toBe(202);
  return TRIGGERED.parse(JSON.parse(res.body)).run_id;
}

async function statuses(ids: readonly string[]): Promise<string[]> {
  const rows = await h.db.selectFrom('runs').select('status').where('id', 'in', ids).execute();
  return rows.map((r) => r.status);
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 250));
  }
}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

/** The values found in `text`, by name, so a failure says what leaked. */
/**
 * The values found in `text`. Logs and OTLP bodies are JSON, so each value is also looked for
 * JSON-escaped (a prompt's newlines are `\n` there), and a long one by its first 24 characters
 * too, so a truncated copy still counts.
 */
function leaks(text: string, values: readonly string[]): string[] {
  return values.filter((v) => {
    const forms = [v, v.slice(0, 24)].flatMap((f) => [f, JSON.stringify(f).slice(1, -1)]);
    return forms.some((f) => text.includes(f));
  });
}

describe('data governance on the seed runs', { timeout: TEST_TIMEOUT_MS }, () => {
  it('REQ-080: no payload, prompt, reply, email or secret reaches info logs, spans or metric labels', async () => {
    const modelUrl = await listen(model);
    worker = spawnWorker(PRODUCT_WORKER, {
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      DATABASE_URL: h.tdb.url,
      WORKER_ID: 'w-governance',
      WORKER_POLL_MS: '100',
      MOCK_WORLD_URL: world?.url ?? '',
      AI_PROVIDER: 'mock',
      AI_BASE_URL: `${modelUrl}/v1`,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: AI_KEY,
      OTEL_ENABLED: 'true',
      OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
    });
    const listening = await worker.waitFor(isMsg('metrics listening'), 30_000);
    const metricsPort = z.number().int().parse(listening['port']);

    const runIds = await Promise.all(samples.map((s) => trigger(s)));
    // Every run settles or pauses; then each pause is approved and every run ends.
    await waitUntil(
      async () =>
        (await statuses(runIds)).every((s) => TERMINAL.has(s) || s === 'waiting_approval'),
      90_000,
    );
    const pending = await h.db
      .selectFrom('approvals')
      .select('id')
      .where('status', '=', 'pending')
      .execute();
    for (const { id } of pending) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/approvals/${id}/approve`,
        headers: { ...AUTH, 'content-type': 'application/json' },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    await waitUntil(async () => (await statuses(runIds)).every((s) => TERMINAL.has(s)), 90_000);

    const workerMetrics = await (
      await fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`)
    ).text();
    const apiMetrics = await h.metrics.registry.metrics();
    // SIGTERM flushes the last spans to the collector before the worker exits; the api's too.
    expect(await worker.stop()).toBe(0);
    expect(await apiTracing?.shutdown()).toBe('flushed');
    // Traces only: a default metric or log exporter with no collector behind it stalls the flush.
    expect(worker.lines.filter(isMsg('trace flush incomplete'))).toEqual([]);

    // The checks would pass on nothing: prove each source saw the run.
    expect(pending.length).toBeGreaterThan(0);
    expect(prompts.some((p) => p.includes('cracked charging case'))).toBe(true);
    expect(worker.lines.filter(isMsg('run ended')).length).toBe(samples.length);
    expect(apiLines.some((l) => l['msg'] === 'run queued')).toBe(true);
    expect(exports.join('\n')).toContain('step.attempt');
    expect(exports.join('\n')).toContain('run.trigger');
    expect(workerMetrics).toContain('relay_step_duration_seconds');

    const info = [...worker.lines, ...apiLines].filter(
      (l) => typeof l['level'] !== 'number' || l['level'] >= 30,
    );
    const text = info.map((l) => JSON.stringify(l));
    expect(leaks(text.join('\n'), [...forbidden, ...secrets])).toEqual([]);
    expect(text.filter((t) => EMAIL.test(t))).toEqual([]);
    const spans = exports.join('\n');
    expect(leaks(spans, [...forbidden, ...secrets])).toEqual([]);
    expect(EMAIL.test(spans)).toBe(false);
    for (const scraped of [workerMetrics, apiMetrics]) {
      expect(leaks(scraped, [...forbidden, ...secrets])).toEqual([]);
      expect(EMAIL.test(scraped)).toBe(false);
    }
  });
});
