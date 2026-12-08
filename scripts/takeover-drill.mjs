// REQ-575: run on a dedicated, running core compose stack from the repository root.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { api, compose, docker, lit, sql } from './drill-helpers.mjs';
import { parseArms, reclaimsOf, summarize } from './takeover-drill-plan.mjs';

// The workspace already installs Zod for @relay/contract.
const { z } = createRequire(new URL('../packages/contract/package.json', import.meta.url))('zod');

const WORLD = process.env.MOCK_WORLD_URL ?? 'http://localhost:9210';
const WORKFLOW = 'wf_expense_approval';
const WORKERS = 3;
const CONCURRENCY = 4;
const LATENCY_MS = 3_000;
const WAIT_MS = 120_000;
const runId = z.string().regex(/^run_[0-9a-f-]+$/);
const worldConfig = z.object({ mode: z.string(), fail_rate: z.number(), latency_ms: z.number() });
const jobRows = z.array(
  z.object({
    run_id: runId,
    status: z.string(),
    state: z.string(),
    reclaim_count: z.number().int(),
    lease_owner: z.string().nullable(),
    left_ms: z.number().nullable(),
    dispatching: z.boolean(),
  }),
);
const containers = z.array(
  z.object({
    Id: z.string(),
    Config: z.object({
      Hostname: z.string(),
      Labels: z.object({ 'com.docker.compose.container-number': z.string().regex(/^\d+$/) }),
    }),
  }),
);

function argumentsOf() {
  const { values } = parseArgs({
    options: {
      arms: { type: 'string', default: '20000:5000,10000:2500,6000:1500' },
      trials: { type: 'string', default: '6' },
      'pressure-runs': { type: 'string', default: '48' },
      'worker-cpus': { type: 'string', default: '0.1' },
      'postgres-cpus': { type: 'string', default: '0.5' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return null;
  const integer = (min, max) =>
    z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
  const cpus = z.string().regex(/^\d+(\.\d+)?$/);
  const parsed = z
    .object({
      arms: z.string().transform(parseArms),
      trials: integer(1, 30),
      'pressure-runs': integer(1, 400),
      'worker-cpus': cpus,
      'postgres-cpus': cpus,
    })
    .parse(values);
  return parsed;
}

function inputsAndSecret(count, label) {
  const sample = readFileSync('pack/data/sample_payloads.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((s) => s.id === 'pay_102');
  const { body } = z
    .object({
      workflow: z.literal(WORKFLOW),
      body: z.object({
        employee_email: z.email(),
        amount_usd: z.number().positive().max(100),
        description: z.string(),
      }),
    })
    .parse(sample);
  const seeds = z
    .object({ workflows: z.array(z.object({ id: z.string(), trigger: z.unknown() })) })
    .parse(JSON.parse(readFileSync('pack/data/seed_workflows.json', 'utf8')));
  const { secret } = z
    .object({ type: z.literal('webhook'), secret: z.string().min(1) })
    .parse(seeds.workflows.find((w) => w.id === WORKFLOW)?.trigger);
  const inputs = Array.from({ length: count }, (_, i) => ({
    ...body,
    description: `${body.description} (takeover drill ${label}/${i + 1})`,
  }));
  return { inputs, secret };
}

async function submit(count, label) {
  const { inputs, secret } = inputsAndSecret(count, label);
  const ids = [];
  for (const body of inputs) {
    const response = await api('POST', `/hooks/${WORKFLOW}`, body, { 'x-relay-secret': secret });
    ids.push(z.object({ run_id: runId }).parse(response).run_id);
  }
  return ids;
}

async function world(path, body) {
  const response = await fetch(`${WORLD}/admin/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`mock world ${path} returned ${response.status}`);
  return response.json();
}

function scale(count, overlay) {
  const files = overlay ? ['-f', 'compose.yaml', '-f', overlay] : [];
  compose(
    ...files,
    'up',
    '-d',
    '--no-build',
    '--no-deps',
    '--wait',
    '--scale',
    `worker=${count}`,
    'worker',
  );
}

function workers() {
  const ids = compose('ps', '-q', 'worker').trim().split(/\s+/).filter(Boolean);
  return containers
    .parse(JSON.parse(docker('inspect', ...ids)))
    .sort(
      (a, b) =>
        Number(a.Config.Labels['com.docker.compose.container-number']) -
        Number(b.Config.Labels['com.docker.compose.container-number']),
    );
}

function jobs(ids) {
  return jobRows.parse(
    JSON.parse(
      sql(`SELECT coalesce(json_agg(q), '[]') FROM (
             SELECT j.run_id, j.state, j.lease_owner, r.status, r.reclaim_count,
                    (extract(epoch FROM j.lease_expires_at - now()) * 1000)::float8 AS left_ms,
                    EXISTS (SELECT 1 FROM steps s WHERE s.run_id = j.run_id
                            AND s.status = 'dispatching') AS dispatching
               FROM jobs j JOIN runs r ON r.id = j.run_id
              WHERE j.run_id IN (${ids.map(lit).join(',')})
           ) q`),
    ),
  );
}

async function waitFor(description, check, timeoutMs = WAIT_MS, everyMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value !== undefined) return value;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${description}`);
}

const waitSucceeded = (ids) =>
  waitFor(`${ids.length} runs to succeed`, () => {
    const rows = jobs(ids);
    const ended = rows.find(({ status }) => status === 'failed' || status === 'cancelled');
    if (ended) throw new Error(`${ended.run_id} ended ${ended.status}`);
    return rows.length === ids.length && rows.every(({ status }) => status === 'succeeded')
      ? rows
      : undefined;
  });

const heldBy = (row, worker) => row.lease_owner?.startsWith(`${worker.Config.Hostname}:`) === true;

/** Kill -9 a worker mid-send and time until its run holds a lease from another worker. */
async function takeover(victim, label) {
  const ids = await submit(CONCURRENCY * WORKERS, label);
  const target = await waitFor('a dispatching lease on the victim', () =>
    jobs(ids).find((row) => row.state === 'leased' && row.dispatching && heldBy(row, victim)),
  );
  const [before] = jobs([target.run_id]);
  docker('kill', '--signal', 'SIGKILL', victim.Id);
  const killedAt = Date.now();
  await waitFor(
    `${target.run_id} to be claimed again`,
    () => {
      const [row] = jobs([target.run_id]);
      return row.reclaim_count > before.reclaim_count ? row : undefined;
    },
    WAIT_MS,
    50,
  );
  const takeoverMs = Date.now() - killedAt;
  return { ids, trial: { takeoverMs, leftMs: before.left_ms ?? 0 } };
}

/** Warn-or-worse worker log lines since a time, counted by message, to tell why a run moved. */
function warningsSince(ids, since) {
  const counts = {};
  for (const id of ids) {
    const out = spawnSync('docker', ['logs', '--since', since, id], { encoding: 'utf8' });
    for (const line of `${out.stdout}${out.stderr}`.split('\n')) {
      if (!line.startsWith('{')) continue;
      const entry = z.object({ level: z.number(), msg: z.string() }).safeParse(JSON.parse(line));
      if (entry.success && entry.data.level >= 40)
        counts[entry.data.msg] = (counts[entry.data.msg] ?? 0) + 1;
    }
  }
  return counts;
}

// docker update ignores --cpus 0, so a cap is lifted by setting it to every CPU the host has.
const hostCpus = () => docker('info', '--format', '{{.NCPU}}').trim();

function cpusOf(target, cpus) {
  docker('update', '--cpus', cpus, target);
}

async function arm(options, { leaseMs, heartbeatMs }, temp) {
  const overlay = join(temp, `compose.${leaseMs}.yaml`);
  writeFileSync(
    overlay,
    `services:\n  worker:\n    environment:\n` +
      `      WORKER_LEASE_MS: "${leaseMs}"\n      WORKER_HEARTBEAT_MS: "${heartbeatMs}"\n` +
      `      WORKER_CONCURRENCY: "${CONCURRENCY}"\n      DATABASE_POOL_MAX: "${CONCURRENCY + 2}"\n`,
  );
  scale(0, overlay);
  scale(WORKERS, overlay);
  await world('reset', {});
  await world('config', { latency_ms: LATENCY_MS });

  const trials = [];
  const all = [];
  for (let t = 0; t < options.trials; t += 1) {
    const victim = workers()[t % WORKERS];
    const { ids, trial } = await takeover(victim, `${leaseMs}-${t}`);
    trials.push(trial);
    all.push(...ids);
    scale(WORKERS, overlay);
    await waitSucceeded(ids);
  }

  // No kills from here: any reclaim is a live worker losing its lease to starvation.
  const stats = () =>
    z
      .object({ upd: z.number(), hot: z.number() })
      .parse(
        JSON.parse(
          sql(
            `SELECT json_build_object('upd', n_tup_upd, 'hot', n_tup_hot_upd) FROM pg_stat_user_tables WHERE relname = 'jobs'`,
          ),
        ),
      );
  const pressure = {};
  for (const [name, starve] of [
    ['idle', false],
    ['starved', true],
  ]) {
    const ids0 = workers().map(({ Id }) => Id);
    const postgres = compose('ps', '-q', 'postgres').trim();
    if (starve) {
      for (const id of ids0) cpusOf(id, options['worker-cpus']);
      cpusOf(postgres, options['postgres-cpus']);
    }
    const since = new Date().toISOString();
    const startedAt = Date.now();
    const s0 = stats();
    try {
      const ids = await submit(options['pressure-runs'], `${leaseMs}-${name}`);
      const rows = await waitSucceeded(ids);
      all.push(...ids);
      const warnings = warningsSince(ids0, since);
      const s1 = stats();
      pressure[name] = {
        runs: ids.length,
        seconds: Math.round((Date.now() - startedAt) / 100) / 10,
        reclaims: reclaimsOf(rows, warnings),
        warnings,
        jobUpdatesPerRun: Math.round(((s1.upd - s0.upd) / ids.length) * 10) / 10,
        hotRatio:
          s1.upd === s0.upd
            ? null
            : Math.round(((s1.hot - s0.hot) / (s1.upd - s0.upd)) * 100) / 100,
      };
    } finally {
      if (starve) {
        for (const id of ids0) cpusOf(id, hostCpus());
        cpusOf(postgres, hostCpus());
      }
    }
  }
  duplicationCheck();
  return { leaseMs, heartbeatMs, takeover: summarize(trials), trials, pressure };
}

function duplicationCheck() {
  const check = spawnSync('python3', ['pack/scripts/duplication_check.py', '--url', WORLD], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  if (check.error) throw check.error;
  if (check.status !== 0)
    throw new Error(
      `duplication_check exited ${check.status ?? check.signal}: ${check.stdout}${check.stderr}`,
    );
}

const errorText = (error) => (error instanceof Error ? error.message : String(error));

async function run(options) {
  if (!process.env.RELAY_DEMO_TOKEN) throw new Error('set RELAY_DEMO_TOKEN');
  const config = worldConfig.parse(await world('config'));
  const temp = mkdtempSync(join(tmpdir(), 'relay-takeover-drill-'));
  const results = [];
  const errors = [];
  try {
    for (const pair of options.arms) {
      const result = await arm(options, pair, temp);
      console.log(JSON.stringify(result));
      results.push(result);
    }
  } catch (error) {
    errors.push(errorText(error));
  }
  for (const cleanup of [
    () => scale(0),
    () => scale(1),
    () => world('config', config),
    () => rmSync(temp, { recursive: true }),
  ]) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(`cleanup: ${errorText(error)}`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join(' | '));
  return results;
}

try {
  const options = argumentsOf();
  if (options === null) {
    console.log(
      'Usage: pnpm drill:takeover [--arms 20000:5000,10000:2500] [--trials 6] [--pressure-runs 48] [--worker-cpus 0.1] [--postgres-cpus 0.5]',
    );
  } else {
    const results = await run(options);
    const line = results
      .map(
        (r) =>
          `lease=${r.leaseMs}/${r.heartbeatMs} takeover_p50=${r.takeover.p50Ms} max=${r.takeover.maxMs} lease_lapsed=${r.pressure.idle.reclaims.leaseLapsed}+${r.pressure.starved.reclaims.leaseLapsed} handed_back=${r.pressure.starved.reclaims.handedBack}`,
      )
      .join('; ');
    console.log(`PASS REQ-575 ${line} duplicates=0`);
  }
} catch (error) {
  console.error(`FAIL REQ-575 ${errorText(error).replace(/\s+/g, ' ').trim()}`);
  process.exitCode = 1;
}
