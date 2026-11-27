// pnpm load --scenario <1-4>: the SAD section 2 load scenarios against a running stack
// (core compose, AI_PROVIDER=mock). Prints one JSON summary for an EXPERIMENTS.md entry.
// Node's own fetch (undici) only, so no new dependency (D-181).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// pnpm 9 passes a `--` separator through, so a leading one is dropped.
const argv = process.argv.slice(2);
const { values: opt } = parseArgs({
  args: argv[0] === '--' ? argv.slice(1) : argv,
  options: {
    scenario: { type: 'string' },
    url: { type: 'string', default: process.env.RELAY_URL ?? 'http://localhost:8080' },
    world: { type: 'string', default: process.env.MOCK_WORLD_URL ?? 'http://localhost:9210' },
    rps: { type: 'string', default: '20' },
    seconds: { type: 'string', default: '120' },
    count: { type: 'string', default: '500' },
    'settle-seconds': { type: 'string', default: '300' },
  },
});

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const REQUEST_TIMEOUT_MS = 10_000;
// Trace reads while settling; bounded so the poll doesn't become load of its own.
const SETTLE_CONCURRENCY = 8;
const ACCEPTED = new Set([200, 201, 202]);
const TRACE_WORKFLOW = 'wf_load_trace_50';
const DUP_CHECK = fileURLToPath(new URL('../pack/scripts/duplication_check.py', import.meta.url));

const token = process.env.RELAY_DEMO_TOKEN;
if (!token) fail('RELAY_DEMO_TOKEN is not set');
const scenario = Number(opt.scenario);
if (![1, 2, 3, 4].includes(scenario)) fail('--scenario must be 1, 2, 3 or 4');
const rps = positive('rps');
const seconds = positive('seconds');
const count = positive('count');
const settleMs = positive('settle-seconds') * 1000;

function fail(message) {
  console.error(`load: ${message}`);
  process.exit(2);
}

function positive(name) {
  const n = Number(opt[name]);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive number`);
  return n;
}

async function call(method, path, body, base = opt.url) {
  const started = performance.now();
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  const ms = performance.now() - started;
  let json;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, ms };
}

/** Nearest-rank percentile in ms, rounded to 0.1. */
function pct(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, i)] * 10) / 10;
}

function latency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { n: sorted.length, p50: pct(sorted, 50), p95: pct(sorted, 95), p99: pct(sorted, 99) };
}

function countBy(items, key) {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function expenseInput(i) {
  // A distinct employee per trigger, so no two runs send the same email body (SAD 2, 9c).
  const tag = `${Date.now().toString(36)}-${String(i)}`;
  return {
    amount_usd: 40,
    description: `Load test expense ${tag}`,
    employee_email: `load-${tag}@example.com`,
  };
}

/** Fires manual triggers at a fixed rate (open loop) and records each response. */
async function triggerAtRate(workflowId, ratePerSec, durationSec) {
  const total = Math.round(ratePerSec * durationSec);
  const gapMs = 1000 / ratePerSec;
  const t0 = performance.now();
  const pending = [];
  for (let i = 0; i < total; i++) {
    const due = t0 + i * gapMs;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    // Latency counts from the due time, so a lagging client can't hide a slow api.
    pending.push(
      call('POST', `/workflows/${workflowId}/trigger`, { input: expenseInput(i) }).then(
        (r) => ({ ...r, ms: performance.now() - due }),
        (err) => ({ status: `error:${err.name}`, json: undefined, ms: performance.now() - due }),
      ),
    );
  }
  return Promise.all(pending);
}

/** Runs fn over items with at most `limit` in flight. */
async function pool(items, limit, fn) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(lanes);
}

/** Polls each run until it ends or the settle deadline passes, then returns the traces. */
async function settle(runIds) {
  const deadline = Date.now() + settleMs;
  const done = new Map();
  let open = [...runIds];
  while (open.length > 0 && Date.now() < deadline) {
    await pool(open, SETTLE_CONCURRENCY, async (id) => {
      // A failed read is retried on the next pass; it says nothing about the run.
      const r = await call('GET', `/runs/${id}`).catch(() => undefined);
      if (r?.status === 200 && TERMINAL.has(r.json?.status)) done.set(id, r.json);
    });
    open = open.filter((id) => !done.has(id));
    if (open.length > 0) await sleep(1000);
  }
  return { traces: [...done.values()], unfinished: open.length };
}

function runStats(traces, unfinished, triggered) {
  const ms = (a, b) => new Date(b).getTime() - new Date(a).getTime();
  const starts = traces.filter((t) => t.started_at).map((t) => ms(t.created_at, t.started_at));
  const started = traces.filter((t) => t.started_at && t.finished_at);
  const firstStart = Math.min(...started.map((t) => new Date(t.started_at).getTime()));
  const lastEnd = Math.max(...started.map((t) => new Date(t.finished_at).getTime()));
  const succeeded = traces.filter((t) => t.status === 'succeeded').length;
  const failed = traces.filter((t) => t.status === 'failed');
  return {
    runs_by_status: { ...countBy(traces, (t) => t.status), unfinished },
    // Over triggers sent, so a refused trigger counts against completion too.
    completion_ratio: triggered === 0 ? null : succeeded / triggered,
    failed_runs: failed.map((t) => ({
      run_id: t.run_id,
      error: t.error?.code ?? null,
      attempts: t.steps?.at(-1)?.attempts?.length ?? null,
    })),
    schedule_to_start_ms: latency(starts),
    drain_s: started.length === 0 ? null : (lastEnd - firstStart) / 1000,
  };
}

async function worldConfig(config) {
  const res = await call('POST', '/admin/config', config, opt.world);
  if (res.status !== 200) fail(`mock world config answered ${String(res.status)}`);
}

function duplicationCheck() {
  const out = spawnSync('python3', ['-I', DUP_CHECK, '--url', opt.world], { encoding: 'utf8' });
  return { exit_code: out.status, output: out.stdout.trim() };
}

async function triggerScenario(onTriggered = () => undefined) {
  const responses = await triggerAtRate('wf_expense_approval', rps, seconds);
  onTriggered();
  const accepted = responses.filter((r) => ACCEPTED.has(r.status));
  const runIds = accepted.map((r) => r.json?.run_id ?? r.json?.id).filter(Boolean);
  const { traces, unfinished } = await settle(runIds);
  return {
    requests: responses.length,
    responses_by_status: countBy(responses, (r) => String(r.status)),
    // Accepted responses only: a fast 503 must not pull the percentiles down.
    trigger_latency_ms: latency(accepted.map((r) => r.ms)),
    ...runStats(traces, unfinished, responses.length),
  };
}

async function enqueueScenario() {
  const responses = [];
  for (let i = 0; i < count; i++) {
    responses.push(
      await call('POST', '/workflows/wf_expense_approval/trigger', { input: expenseInput(i) }),
    );
  }
  const runIds = responses.map((r) => r.json?.run_id ?? r.json?.id).filter(Boolean);
  console.error(`load: ${String(runIds.length)} runs queued; start the worker now`);
  const { traces, unfinished } = await settle(runIds);
  return {
    requests: responses.length,
    responses_by_status: countBy(responses, (r) => String(r.status)),
    ...runStats(traces, unfinished, responses.length),
  };
}

/** A self-looping condition stopped by its 50-step cap: a finished run with 50 steps. */
async function traceRun() {
  const definition = {
    id: TRACE_WORKFLOW,
    name: 'Load test 50-step trace',
    trigger: { type: 'manual' },
    entry: 'spin',
    limits: { max_steps: 50 },
    nodes: [
      {
        id: 'spin',
        type: 'condition',
        params: { left: '1', op: 'equals', right: '1' },
        on_true: 'spin',
        on_false: 'spin',
      },
    ],
  };
  const created = await call('POST', '/workflows', definition);
  if (created.status !== 201 && created.status !== 409) {
    fail(`creating ${TRACE_WORKFLOW} answered ${String(created.status)}`);
  }
  await call('POST', `/workflows/${TRACE_WORKFLOW}/publish`);
  const run = await call('POST', `/workflows/${TRACE_WORKFLOW}/trigger`, { input: {} });
  const runId = run.json?.run_id ?? run.json?.id;
  if (!runId) fail(`triggering ${TRACE_WORKFLOW} answered ${String(run.status)}`);
  const { traces } = await settle([runId]);
  const steps = traces[0]?.steps?.length ?? 0;
  if (steps !== 50) fail(`trace run ${runId} has ${String(steps)} steps, not 50`);
  return runId;
}

async function readTraces(runId, untilDone) {
  const samples = [];
  const statuses = [];
  while (!untilDone()) {
    const r = await call('GET', `/runs/${runId}`).catch((err) => ({
      status: `error:${err.name}`,
      ms: REQUEST_TIMEOUT_MS,
    }));
    if (r.status === 200) samples.push(r.ms);
    statuses.push(r.status);
    await sleep(50);
  }
  return {
    responses_by_status: countBy(statuses, String),
    trace_read_ms: latency(samples),
  };
}

let summary;
if (scenario === 1) {
  summary = await triggerScenario();
} else if (scenario === 2) {
  summary = await enqueueScenario();
} else if (scenario === 3) {
  await call('POST', '/admin/reset', {}, opt.world);
  await worldConfig({ fail_rate: 0.3 });
  try {
    summary = await triggerScenario();
  } finally {
    await worldConfig({ mode: 'ok', fail_rate: 0, latency_ms: 0 });
  }
  summary.duplication_check = duplicationCheck();
} else {
  const runId = await traceRun();
  let done = false;
  const reads = readTraces(runId, () => done);
  // Reads overlap the trigger traffic only, not the settle polling after it.
  const load = await triggerScenario(() => {
    done = true;
  });
  summary = { trace_run_id: runId, ...(await reads), background: load };
}

console.log(JSON.stringify({ scenario, rps, seconds, count, ...summary }, null, 2));
