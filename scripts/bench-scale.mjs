// REQ-588: `pnpm bench:scale`. For each adapter set and worker count it starts a fresh stack
// (compose.yaml + compose.bench.yaml, profile scale, two api replicas), holds the server-sent
// event streams, steps the trigger rate up with `pnpm load --scenario 5`, samples waits on
// NOTIFY's commit lock, and prints one table row per arm. Run from the repository root with
// Docker and built images (`docker compose build`). It binds the core ports (5432, 8080, 8081,
// 9210), so nothing else may hold them.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { cpus, totalmem } from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { docker } from './drill-helpers.mjs';
import {
  BENCH_DEFAULTS,
  armRow,
  cpuBusy,
  failedRow,
  markdownTable,
  metricValue,
  notifyLockReport,
  parseAdapters,
  parseCounts,
} from './bench-scale-report.mjs';

const PROJECT = 'relay-bench';
const APIS = ['http://127.0.0.1:8080', 'http://127.0.0.1:8081'];
const WORLD = 'http://127.0.0.1:9210';
const DATABASE_URL = 'postgres://relay:relay@127.0.0.1:5432/relay';
// Matches the api's per-caller stream cap (DEFAULT_EVENT_STREAM.maxPerCaller).
const STREAMS_PER_KEY = 20;
const SAMPLE_MS = BENCH_DEFAULTS.sampleMs;
// Backends waiting on the lock every NOTIFY commit takes (AccessExclusiveLock on object 0 of
// pg_database, shown as wait_event 'object').
const NOTIFY_WAITERS = `SELECT count(*)::int AS n FROM pg_stat_activity
  WHERE wait_event_type = 'Lock' AND wait_event = 'object'`;

const argv = process.argv.slice(2);
const { values: opt } = parseArgs({
  args: argv[0] === '--' ? argv.slice(1) : argv,
  options: {
    adapters: { type: 'string', default: BENCH_DEFAULTS.adapters },
    workers: { type: 'string', default: BENCH_DEFAULTS.workers },
    concurrency: { type: 'string', default: BENCH_DEFAULTS.concurrency },
    'stages-per-worker': { type: 'string', default: BENCH_DEFAULTS.stagesPerWorker },
    'stage-seconds': { type: 'string', default: BENCH_DEFAULTS.stageSeconds },
    'latency-ms': { type: 'string', default: BENCH_DEFAULTS.latencyMs },
    streams: { type: 'string', default: BENCH_DEFAULTS.streams },
    out: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});

function fail(message) {
  console.error(`bench:scale: ${message}`);
  process.exit(2);
}

const adapters = parseAdapters(opt.adapters) ?? fail('--adapters takes postgres and/or redis');
const workerCounts = parseCounts(opt.workers) ?? fail('--workers takes counts like 1,3,10');
const perWorker = parseCounts(opt['stages-per-worker']) ?? fail('--stages-per-worker takes rates');
/** One positive whole number, so `--concurrency 4,5` is refused rather than read as 4. */
const one = (text, message) => {
  const counts = parseCounts(text);
  return counts?.length === 1 ? counts[0] : fail(message);
};
const concurrency = one(opt.concurrency, '--concurrency takes one count');
const stageSeconds = one(opt['stage-seconds'], '--stage-seconds takes one number of seconds');
// 0 measures throughput alone; the default is REQ-588's 5,000 live console connections.
const streamTarget = /^(0|[1-9]\d*)$/.test(opt.streams)
  ? Number(opt.streams)
  : fail('--streams takes a count');
const latencyMs = Number(opt['latency-ms']);
if (!Number.isInteger(latencyMs) || latencyMs < 0) fail('--latency-ms must be 0 or more');

const compose = (env, ...args) =>
  execFileSync(
    'docker',
    [
      'compose',
      '-p',
      PROJECT,
      '-f',
      'compose.yaml',
      '-f',
      'compose.bench.yaml',
      '--profile',
      'scale',
      ...args,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300_000,
      env: { ...process.env, ...env },
    },
  );

/** One JSON call with its own socket, so nothing pooled outlives a stack. */
function call(method, url, token, body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        agent: false,
        timeout: 10_000,
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () =>
          (res.statusCode ?? 0) >= 300
            ? reject(new Error(`${method} ${url} -> ${String(res.statusCode)} ${text}`))
            : resolve(text === '' ? null : JSON.parse(text)),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${url} timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}

async function mintKey(demoToken, name, scopes) {
  const created = await call('POST', `${APIS[0]}/api-keys`, demoToken, { name, scopes });
  return created.key;
}

/**
 * Opens one stream and keeps it. `held` stays true until the server ends it; `runs` counts the
 * run frames it carried, so a held stream that delivered nothing still shows.
 */
function openStream(base, key) {
  return new Promise((resolve) => {
    const stream = { held: false, runs: 0, status: 0, req: null };
    const req = request(`${base}/events`, {
      agent: false,
      headers: { authorization: `Bearer ${key}`, accept: 'text/event-stream' },
    });
    stream.req = req;
    // An api that takes the connection but never answers counts as refused, not a hang.
    const noAnswer = setTimeout(() => req.destroy(new Error('no response headers')), 10_000);
    req.on('response', (res) => {
      clearTimeout(noAnswer);
      stream.status = res.statusCode ?? 0;
      if (stream.status !== 200) {
        res.resume();
        resolve(stream);
        return;
      }
      stream.held = true;
      res.setEncoding('utf8');
      let partial = '';
      res.on('data', (chunk) => {
        const lines = (partial + chunk).split('\n');
        partial = lines.pop() ?? '';
        stream.runs += lines.filter((l) => l === 'event: run').length;
      });
      res.on('close', () => (stream.held = false));
      resolve(stream);
    });
    req.on('error', () => {
      clearTimeout(noAnswer);
      stream.held = false;
      resolve(stream);
    });
    req.end();
  });
}

async function holdStreams(demoToken, target) {
  const keys = Math.ceil(target / STREAMS_PER_KEY);
  const streams = [];
  for (let k = 0; k < keys; k++) {
    const key = await mintKey(demoToken, `bench-sse-${String(k)}`, ['runs:read']);
    const base = APIS[k % APIS.length];
    const n = Math.min(STREAMS_PER_KEY, target - k * STREAMS_PER_KEY);
    streams.push(...(await Promise.all(Array.from({ length: n }, () => openStream(base, key)))));
  }
  return streams;
}

function sampleNotifyLock(client) {
  const samples = [];
  let stopped = false;
  // A failed sample ends sampling; the arm reports how many it got rather than crash.
  const done = (async () => {
    while (!stopped) {
      const started = Date.now();
      const { rows } = await client.query(NOTIFY_WAITERS);
      samples.push(rows[0].n);
      await sleep(Math.max(0, SAMPLE_MS - (Date.now() - started)));
    }
  })().catch((err) => {
    console.error(`bench:scale: NOTIFY sampling stopped: ${err.message}`);
  });
  // Safe to call twice: the second call waits on the same loop and gets the same samples.
  return async () => {
    stopped = true;
    await done;
    return samples;
  };
}

/** The host's aggregate CPU line, or null off Linux. */
function cpuLine() {
  try {
    return readFileSync('/proc/stat', 'utf8').split('\n')[0];
  } catch {
    return null;
  }
}

function runLoad(loadKey, workers) {
  const stages = perWorker.map((r) => r * workers).join(',');
  const args = [
    'scripts/load.mjs',
    '--scenario',
    '5',
    '--url',
    APIS.join(','),
    '--world',
    WORLD,
    '--stages',
    stages,
    '--stage-seconds',
    String(stageSeconds),
    '--latency-ms',
    String(latencyMs),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('node', args, {
      env: { ...process.env, RELAY_DEMO_TOKEN: loadKey },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`load exited ${String(code)}`)),
    );
  });
}

function fallbacks(env) {
  let total = 0;
  for (const service of ['api', 'api-2']) {
    const text = compose(
      env,
      'exec',
      '-T',
      service,
      'node',
      '-e',
      "fetch('http://127.0.0.1:9465/metrics').then(r=>r.text()).then(t=>process.stdout.write(t))",
    );
    total +=
      metricValue(text, 'relay_adapter_fallbacks_total', '{port="rate_limit"}') +
      metricValue(text, 'relay_adapter_fallbacks_total', '{port="event_bus"}');
  }
  return total;
}

/** Null when an api is gone, so the arm still reports what it measured. */
function fallbacksOrNull(env) {
  try {
    return fallbacks(env);
  } catch {
    return null;
  }
}

async function runArm(mode, workers) {
  const demoToken = randomBytes(32).toString('base64');
  const env = {
    RELAY_ADAPTERS: mode,
    RELAY_DEMO_TOKEN: demoToken,
    WORKER_CONCURRENCY: String(concurrency),
    WORKER_POOL_MAX: String(concurrency + 1),
  };
  compose(env, 'down', '-v', '--remove-orphans');
  const db = new pg.Client({ connectionString: DATABASE_URL });
  // A backend dropped on a saturated host must fail this arm, not crash the run.
  db.on('error', (err) => console.error(`bench:scale: sampler connection: ${err.message}`));
  let streams = [];
  try {
    compose(env, 'up', '-d', '--wait', '--scale', `worker=${String(workers)}`);
    await db.connect();
    const loadKey = await mintKey(demoToken, 'bench-load', [
      'workflows:read',
      'runs:read',
      'runs:write',
    ]);
    streams = await holdStreams(demoToken, streamTarget);
    const opened = streams.filter((s) => s.status === 200).length;
    const stopSampling = sampleNotifyLock(db);
    const cpuBefore = cpuLine();
    const load = await runLoad(loadKey, workers).finally(stopSampling);
    const cpu = cpuBusy(cpuBefore, cpuLine());
    const samples = await stopSampling();
    const sse = {
      target: streamTarget,
      opened,
      held: streams.filter((s) => s.held).length,
      refused: streams.filter((s) => s.status !== 200).length,
      run_frames: streams.reduce((sum, s) => sum + s.runs, 0),
    };
    return {
      row: armRow({
        adapters: mode,
        workers,
        load,
        notify: notifyLockReport(samples),
        cpu,
        sse,
        fallbacks: mode === 'redis' ? fallbacksOrNull(env) : 0,
      }),
      load,
    };
  } finally {
    for (const s of streams) s.req.destroy();
    await db.end().catch(() => undefined);
    if (!opt.keep) compose(env, 'down', '-v', '--remove-orphans');
  }
}

docker('info', '--format', '{{.ServerVersion}}');
const arms = [];
let failed = false;
for (const workers of workerCounts) {
  for (const mode of adapters) {
    console.error(`bench:scale: ${mode} adapters, ${String(workers)} worker(s)`);
    try {
      const arm = await runArm(mode, workers);
      arms.push(arm);
      if (!arm.row.pass) failed = true;
    } catch (err) {
      failed = true;
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`bench:scale: arm ${mode} x ${String(workers)} failed: ${reason}`);
      arms.push({ row: failedRow(mode, workers, reason), load: null });
    }
  }
}

const report = {
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  date: new Date().toISOString(),
  hardware: { cpus: cpus().length, memory_gb: Math.round(totalmem() / 2 ** 30) },
  command: `pnpm bench:scale ${argv.join(' ')}`.trim(),
  settings: {
    concurrency,
    stages_per_worker: perWorker,
    stage_seconds: stageSeconds,
    latency_ms: latencyMs,
  },
  rows: arms.map((a) => a.row),
  loads: arms.map((a) => a.load),
};
if (opt.out) writeFileSync(opt.out, `${JSON.stringify(report, null, 2)}\n`);
console.log(markdownTable(report.rows));
process.exit(failed ? 1 : 0);
