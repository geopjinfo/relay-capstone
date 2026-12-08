// pnpm load --scenario <1-5>: the SAD section 2 load scenarios against a running stack
// (core compose, AI_PROVIDER=mock), and scenario 5, the saturation step test (REQ-275).
// Prints one JSON summary for an EXPERIMENTS.md entry. `--url` takes several api replicas,
// comma-separated, and spreads requests over them round-robin (REQ-262).
// Node's own fetch (undici) only, so no new dependency (D-181).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ACCEPTED,
  countBy,
  latency,
  parseStages,
  refusalsByCode,
  runIdOf,
  stageReport,
} from './load-stages.mjs';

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
    // Scenario 5: offered rates, one stage each, and the delay the mock world adds to every call.
    stages: { type: 'string', default: '5,10,20,40' },
    'stage-seconds': { type: 'string', default: '60' },
    'latency-ms': { type: 'string', default: '200' },
  },
});

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const REQUEST_TIMEOUT_MS = 10_000;
// Trace reads while settling; bounded so the poll doesn't become load of its own.
const SETTLE_CONCURRENCY = 8;
const TRACE_WORKFLOW = 'wf_load_trace_50';
const DUP_CHECK = fileURLToPath(new URL('../pack/scripts/duplication_check.py', import.meta.url));

const token = process.env.RELAY_DEMO_TOKEN;
if (!token) fail('RELAY_DEMO_TOKEN is not set');
const scenario = Number(opt.scenario);
if (![1, 2, 3, 4, 5].includes(scenario)) fail('--scenario must be 1 to 5');
const urls = opt.url
  .split(',')
  .map((u) => u.trim())
  .filter((u) => u !== '');
if (urls.length === 0) fail('--url names no api');
let nextUrl = 0;
/** The next replica, round-robin, as a load balancer without affinity would pick. */
const anyApi = () => urls[nextUrl++ % urls.length];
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

async function call(method, path, body, base = anyApi()) {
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
    refusals_by_code: refusalsByCode(responses),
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
    refusals_by_code: refusalsByCode(responses),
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

/** Every stage's offered rate, checked before anything is sent. */
function stageRates() {
  const rates = parseStages(opt.stages);
  if (rates === null) fail('--stages must list positive rates, e.g. 5,10,20');
  return rates;
}

/**
 * Scenario 5 (REQ-275): every upstream call is delayed by --latency-ms, and triggers step up
 * through --stages, each held for --stage-seconds with no pause between them. Each stage reports
 * what was offered, what was admitted, and how many runs finished inside its own window. A stage
 * keeps up while its own runs' schedule-to-start p95 stays within 2 s; past that the backlog
 * grows, which under production also shows as 503 queue_full. Stage windows are compared with
 * the database's finish times, so the generator and Postgres must share a clock (one host, or
 * NTP).
 */
async function saturationScenario() {
  const rates = stageRates();
  const stageSec = positive('stage-seconds');
  const latencyMs = Number(opt['latency-ms']);
  if (!Number.isFinite(latencyMs) || latencyMs < 0) fail('--latency-ms must be 0 or more');
  await call('POST', '/admin/reset', {}, opt.world);
  await worldConfig({ latency_ms: latencyMs });
  const stages = [];
  try {
    for (const rate of rates) {
      const from = Date.now();
      const responses = await triggerAtRate('wf_expense_approval', rate, stageSec);
      // The window is the stage's own, not stretched by the slowest response in it.
      stages.push({ rate, from, to: from + stageSec * 1000, responses });
    }
    const runIds = stages.flatMap((st) =>
      st.responses.filter((r) => ACCEPTED.has(r.status)).map(runIdOf),
    );
    const { traces, unfinished } = await settle(runIds.filter(Boolean));
    return {
      latency_ms: latencyMs,
      stage_seconds: stageSec,
      apis: urls.length,
      ...stageReport(stages, traces),
      ...runStats(traces, unfinished, runIds.length),
    };
  } finally {
    await worldConfig({ mode: 'ok', fail_rate: 0, latency_ms: 0 });
  }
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
} else if (scenario === 5) {
  summary = await saturationScenario();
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

// Scenario 5 sets its own rates and durations, so the flags for 1 to 4 would only mislead.
const shape = scenario === 5 ? {} : { rps, seconds, count };
console.log(JSON.stringify({ scenario, ...shape, ...summary }, null, 2));
