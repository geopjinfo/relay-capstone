// REQ-593: fault-injection suite. Run from the repository root with Docker and built images
// (`docker compose build`). It brings up its own compose project, relay-faults, on other ports.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { api, docker, lit } from './drill-helpers.mjs';
import { SCENARIOS, evaluate, resultLine, selectScenarios } from './fault-suite-plan.mjs';

// The workspace already installs Zod for @relay/contract.
const { z } = createRequire(new URL('../packages/contract/package.json', import.meta.url))('zod');

const PROJECT = 'relay-faults';
const API = 'http://127.0.0.1:28080';
const WORLD = 'http://127.0.0.1:29210';
const TOXIPROXY = 'http://127.0.0.1:28474';
const WORKFLOW = 'wf_expense_approval';
const WORKERS = 2;
// Long enough that a wave of sends is in flight when a fault lands, short of the 5 s HTTP timeout.
const WORLD_LATENCY_MS = 1_500;
const INFLIGHT_WAIT_MS = 30_000;
const PGDATA = '/var/lib/postgresql/data';
const FILL = `${PGDATA}/fault-fill`;

const runId = z.string().regex(/^run_[0-9a-f-]+$/);
const runRows = z.array(
  z.object({
    run_id: runId,
    status: z.string(),
    error_code: z.string().nullable(),
    reclaim_count: z.number().int(),
  }),
);
const ledger = z.object({
  entries: z.array(
    z.object({
      idempotency_key: z.string().nullable(),
      replayed: z.boolean(),
      status: z.number().int(),
    }),
  ),
});

const compose = (...args) =>
  docker('compose', '-p', PROJECT, '-f', 'compose.yaml', '-f', 'compose.faults.yaml', ...args);
const psql = (query) =>
  compose('exec', '-T', 'postgres', 'psql', '-U', 'relay', '-d', 'relay', '-tAc', query).trim();
const errorText = (error) => (error instanceof Error ? error.message : String(error));

function argumentsOf() {
  const { values } = parseArgs({
    options: {
      only: { type: 'string' },
      runs: { type: 'string', default: '8' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return null;
  return {
    scenarios: selectScenarios(values.only),
    runs: z.coerce.number().int().min(2).max(40).parse(values.runs),
    out: values.out,
    keep: values.keep,
  };
}

async function http(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${base}${path} -> ${response.status} ${text}`);
  return text === '' ? null : JSON.parse(text);
}
const toxics = {
  reset: () => http(TOXIPROXY, 'POST', '/reset'),
  enable: (proxy, enabled) => http(TOXIPROXY, 'POST', `/proxies/${proxy}`, { enabled }),
  add: (proxy, type, stream, attributes) =>
    http(TOXIPROXY, 'POST', `/proxies/${proxy}/toxics`, {
      name: `${type}_${stream}`,
      type,
      stream,
      toxicity: 1,
      attributes,
    }),
};
const DB_PROXIES = ['pgbouncer', 'postgres-listen'];

/** Retries a check that may throw while the fault is on, until it returns a value or time runs out. */
async function waitFor(description, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = `: ${errorText(error)}`;
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${description}${last}`);
}

const postgresReady = () =>
  waitFor(
    'Postgres to accept connections',
    () => (psql('SELECT 1') === '1' ? true : undefined),
    90_000,
  );

function stackUp() {
  compose('up', '-d', '--no-build', '--wait', '--scale', `worker=${WORKERS}`);
}

function runningWorkers() {
  return compose('ps', '-q', '--status', 'running', 'worker').trim().split(/\s+/).filter(Boolean)
    .length;
}

function workload(runs, tag) {
  const samples = readFileSync('pack/data/sample_payloads.jsonl', 'utf8').trim().split('\n');
  const { body } = z
    .object({ body: z.object({ employee_email: z.email(), amount_usd: z.number().max(100) }) })
    .loose()
    .parse(JSON.parse(samples.find((line) => line.includes('"pay_102"')) ?? 'null'));
  const seeds = JSON.parse(readFileSync('pack/data/seed_workflows.json', 'utf8'));
  const { secret } = z
    .object({ secret: z.string().min(1) })
    .loose()
    .parse(seeds.workflows.find((w) => w.id === WORKFLOW)?.trigger);
  const inputs = Array.from({ length: runs }, (_, i) => ({
    ...body,
    description: `fault drill ${tag} ${i + 1}`,
  }));
  return { inputs, secret };
}

/** Pushes each run id into `wave` as it is created, so cleanup sees a half-submitted wave. */
async function submit(inputs, secret, wave) {
  const ids = [];
  for (const input of inputs) {
    const res = await api('POST', `/hooks/${WORKFLOW}`, input, { 'x-relay-secret': secret }, API);
    const id = z.object({ run_id: runId }).parse(res).run_id;
    ids.push(id);
    wave.push(id);
  }
  return ids;
}

function rows(ids) {
  return runRows.parse(
    JSON.parse(
      psql(`SELECT coalesce(json_agg(q ORDER BY q.run_id), '[]') FROM (
              SELECT id AS run_id, status, error->>'code' AS error_code, reclaim_count
                FROM runs WHERE id IN (${ids.map(lit).join(',')})) q`),
    ),
  );
}

const inflight = (ids) =>
  waitFor(
    'a send in flight',
    () =>
      Number(
        psql(`SELECT count(*) FROM steps WHERE status = 'dispatching'
                AND run_id IN (${ids.map(lit).join(',')})`),
      ) > 0
        ? true
        : undefined,
    INFLIGHT_WAIT_MS,
  );

/** Polls until every run is terminal or the bound passes; returns the elapsed time either way. */
async function settle(ids, boundMs, since) {
  const terminal = new Set(['succeeded', 'failed', 'cancelled']);
  try {
    await waitFor(
      'every run to finish',
      () => {
        const current = rows(ids);
        return current.length === ids.length && current.every((r) => terminal.has(r.status))
          ? true
          : undefined;
      },
      Math.max(0, boundMs - (Date.now() - since)),
    );
  } catch {
    // Reported by evaluate() as a run still running; the elapsed time shows by how much.
  }
  return Date.now() - since;
}

function logsSince(service, since) {
  return compose('logs', '--no-log-prefix', '--since', since, service);
}

function workerClockOffsetMs() {
  const line = compose('logs', '--no-log-prefix', '--tail', '1', 'worker')
    .trim()
    .split('\n')
    .at(-1);
  const { time } = z
    .object({ time: z.string() })
    .loose()
    .parse(JSON.parse(line ?? 'null'));
  return Date.parse(time) - Date.now();
}

function recreateWorkers(skewMs) {
  process.env.RELAY_FAULT_CLOCK_SKEW_MS = String(skewMs);
  compose(
    'up',
    '-d',
    '--no-build',
    '--no-deps',
    '--wait',
    '--scale',
    `worker=${WORKERS}`,
    'worker',
  );
}

const sentWithLatency = (ids, minMs) =>
  Number(
    psql(`SELECT coalesce(min(duration_ms), 0) FROM steps
           WHERE node_type = 'notify' AND status = 'succeeded'
             AND run_id IN (${ids.map(lit).join(',')})`),
  ) >= minMs;

// The pool's errors, not the LISTEN session's, so a cut that misses the pool can't count.
const poolFailedSince = (since) => logsSince('worker', since).includes('"DatabaseFailureError"');

/** Per scenario: inject, heal and observed(). Each returns once its effect is in place. */
const FAULTS = {
  'postgres-restart': {
    before: () => ({ started: psql('SELECT pg_postmaster_start_time()') }),
    inject: () =>
      compose(
        'exec',
        '-T',
        '-u',
        'postgres',
        'postgres',
        'pg_ctl',
        'stop',
        '-m',
        'fast',
        '-D',
        PGDATA,
      ),
    heal: postgresReady,
    observed: ({ started }) => psql('SELECT pg_postmaster_start_time()') !== started,
  },
  'pgbouncer-drop': {
    inject: async () => {
      for (const proxy of [...DB_PROXIES, 'pgbouncer-server']) await toxics.enable(proxy, false);
    },
    heal: () => toxics.reset(),
    observed: (_, { injectedAt }) => poolFailedSince(injectedAt),
  },
  latency: {
    inject: async () => {
      for (const stream of ['upstream', 'downstream']) {
        for (const proxy of DB_PROXIES)
          await toxics.add(proxy, 'latency', stream, { latency: 150 });
        await toxics.add('mock-world', 'latency', stream, { latency: 700 });
      }
    },
    heal: () => toxics.reset(),
    observed: (_, { ids }) => sentWithLatency(ids, WORLD_LATENCY_MS + 1_400),
  },
  'postgres-partition': {
    inject: async () => {
      for (const stream of ['upstream', 'downstream'])
        for (const proxy of DB_PROXIES) await toxics.add(proxy, 'timeout', stream, { timeout: 0 });
    },
    heal: () => toxics.reset(),
    // Longer than the lease, so at least one in-flight run must have been reclaimed.
    observed: (_, { ids }) => rows(ids).some((r) => r.reclaim_count > 0),
  },
  'upstream-partition': {
    inject: () => toxics.add('mock-world', 'timeout', 'downstream', { timeout: 0 }),
    heal: () => toxics.reset(),
    observed: async () =>
      ledger.parse(await http(WORLD, 'GET', '/admin/ledger')).entries.some((e) => e.replayed),
  },
  'disk-full': {
    inject: () =>
      // dd stops at ENOSPC and exits non-zero, which is the point.
      compose(
        'exec',
        '-T',
        'postgres',
        'sh',
        '-c',
        `dd if=/dev/zero of=${FILL} bs=1M 2>/dev/null; sync; df -k ${PGDATA} | tail -1`,
      ),
    heal: async () => {
      compose('exec', '-T', 'postgres', 'rm', '-f', FILL);
      await postgresReady();
    },
    observed: (_, { injectedAt }) =>
      /No space left on device/.test(logsSince('postgres', injectedAt)),
  },
};
for (const s of SCENARIOS) {
  if (s.skewMs !== undefined)
    FAULTS[s.id] = {
      inject: () => recreateWorkers(s.skewMs),
      heal: () => recreateWorkers(0),
      observed: (state) => Math.abs(state.offsetMs - s.skewMs) < 60_000,
      // Read while the skewed workers are still up, before heal() replaces them.
      afterWave: () => ({ offsetMs: workerClockOffsetMs() }),
    };
}

async function runScenario(scenario, runs, wave) {
  const fault = FAULTS[scenario.id];
  await toxics.reset();
  await http(WORLD, 'POST', '/admin/reset', {});
  await http(WORLD, 'POST', '/admin/config', { latency_ms: WORLD_LATENCY_MS });
  const { inputs, secret } = workload(runs, scenario.id);
  const state = { ...(fault.before?.() ?? {}) };
  const failures = [];
  let ids;
  let injectedAt;
  let recoveryMs;
  const workerExited = () => runningWorkers() !== WORKERS;
  let exited;

  if (scenario.holdMs === null) {
    // The fault stays for the whole wave, so recovery is measured from the first submit.
    injectedAt = new Date().toISOString();
    await fault.inject();
    const since = Date.now();
    ids = await submit(inputs, secret, wave);
    recoveryMs = await settle(ids, scenario.boundMs, since);
    Object.assign(state, fault.afterWave?.() ?? {});
    exited = workerExited();
    await fault.heal();
  } else {
    ids = await submit(inputs, secret, wave);
    await inflight(ids);
    injectedAt = new Date().toISOString();
    await fault.inject();
    await sleep(scenario.holdMs);
    exited = workerExited();
    await fault.heal();
    recoveryMs = await settle(ids, scenario.boundMs, Date.now());
  }
  // Let any send the worker abandoned finish at the mock world before reading its ledger.
  await sleep(WORLD_LATENCY_MS * 2);
  // Checked again after recovery: a worker that dies on reconnect must fail the scenario too.
  if (exited || workerExited()) failures.push('a worker exited during the fault or recovery');
  const observation = {
    runs: rows(ids),
    ledger: ledger.parse(await http(WORLD, 'GET', '/admin/ledger')).entries,
    recoveryMs,
    faultObserved: await fault.observed(state, { ids, injectedAt }),
  };
  failures.push(...evaluate(scenario, observation));
  const check = spawnSync('python3', ['pack/scripts/duplication_check.py', '--url', WORLD], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (check.status !== 0)
    failures.push(
      `duplication_check exited ${check.status ?? check.signal}: ${check.stdout.trim()}`,
    );
  return { scenario, observation, failures };
}

/** Puts the stack back for the next scenario and cancels any run the last one left unfinished. */
async function restore(ids) {
  await toxics.reset();
  compose('exec', '-T', 'postgres', 'rm', '-f', FILL);
  process.env.RELAY_FAULT_CLOCK_SKEW_MS = '0';
  stackUp();
  await postgresReady();
  if (ids.length === 0) return;
  const open = rows(ids).filter((r) => !['succeeded', 'failed', 'cancelled'].includes(r.status));
  for (const { run_id: id } of open) {
    // A run can finish on its own between the read and the cancel; the api answers 409 then.
    await api('POST', `/runs/${id}/cancel`, {}, {}, API).catch((error) => {
      if (!errorText(error).includes(' -> 409 ')) throw error;
    });
  }
  if (open.length > 0)
    await settle(
      open.map((r) => r.run_id),
      90_000,
      Date.now(),
    );
  const left = rows(ids).filter((r) => !['succeeded', 'failed', 'cancelled'].includes(r.status));
  if (left.length > 0) throw new Error(`${left.length} run(s) still open after cancel`);
}

function record(results) {
  return {
    req: 'REQ-593',
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    // A result from uncommitted changes can't be pinned to a release.
    dirty: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() !== '',
    finished_at: new Date().toISOString(),
    toxiproxy_image: process.env.RELAY_TOXIPROXY_IMAGE ?? 'pinned in compose.faults.yaml',
    scenarios: results.map(({ scenario, observation, failures }) => ({
      id: scenario.id,
      fault: scenario.fault,
      pass: failures.length === 0,
      line: resultLine(scenario, observation, failures),
      failures,
    })),
  };
}

async function main(options) {
  if (!process.env.RELAY_DEMO_TOKEN) throw new Error('set RELAY_DEMO_TOKEN');
  process.env.RELAY_FAULT_CLOCK_SKEW_MS = '0';
  const results = [];
  const empty = { runs: [], ledger: [], recoveryMs: 0, faultObserved: false };
  try {
    stackUp();
    let broken = null;
    for (const scenario of options.scenarios) {
      let result;
      const wave = [];
      if (broken !== null) {
        result = { scenario, observation: empty, failures: [`not run: ${broken}`] };
      } else {
        try {
          result = await runScenario(scenario, options.runs, wave);
        } catch (error) {
          result = { scenario, observation: empty, failures: [`drill error: ${errorText(error)}`] };
        }
      }
      results.push(result);
      console.log(resultLine(result.scenario, result.observation, result.failures));
      if (broken !== null) continue;
      try {
        await restore(wave);
      } catch (error) {
        broken = `the stack could not be restored after ${scenario.id}: ${errorText(error)}`;
      }
    }
  } finally {
    if (options.out) writeFileSync(options.out, `${JSON.stringify(record(results), null, 2)}\n`);
    if (!options.keep) compose('down', '-v', '--remove-orphans');
  }
  const failed = results.filter((r) => r.failures.length > 0).length;
  console.log(
    `${failed === 0 ? 'PASS' : 'FAIL'} REQ-593 scenarios=${results.length} failed=${failed}`,
  );
  return failed === 0;
}

try {
  const options = argumentsOf();
  if (options === null) {
    console.log(
      `Usage: pnpm chaos:faults [--only ${SCENARIOS.map((s) => s.id).join(',')}] [--runs 8] [--out result.json] [--keep]`,
    );
  } else if (!(await main(options))) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`FAIL REQ-593 ${errorText(error).replace(/\s+/g, ' ').trim()}`);
  process.exitCode = 1;
}
