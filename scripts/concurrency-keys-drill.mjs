// REQ-264 drills with RELAY_CONCURRENCY_KEYS on (D-1694, D-1695): the core compose stack under
// the production profile, its own compose project, and keyed copies of two pack workflows.
//   1. kill -9 of the only worker while a keyed run holds a lease, then a restart;
//   2. two workers (claim batch 2, concurrency 4) over 20 keyed runs.
// A sampler reads every key's leased jobs every 100 ms for the whole drill and fails if any key
// went over its limit. Each drill ends with the pack's duplication check.
// Usage: build relay-api:local and relay-worker:local from this tree (as gate:graded does), then
//   RELAY_DEMO_TOKEN=... node scripts/concurrency-keys-drill.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.RELAY_DEMO_TOKEN) throw new Error('set RELAY_DEMO_TOKEN');
// The overlay turns keys on for the api and the worker, and the intake hold on for the api, so a
// keyed run can be held and released (D-1764); the helpers' `docker compose` calls
// read both files from COMPOSE_FILE.
const overlay = join(mkdtempSync(join(tmpdir(), 'relay-keys-')), 'compose.keys.yaml');
writeFileSync(
  overlay,
  `services:
  migrate:
    environment: { RELAY_PROFILE: production, RELAY_SEED_DEMO: "true" }
  api:
    environment:
      RELAY_PROFILE: production
      RELAY_DEMO_TOKEN_DISABLED: "false"
      RELAY_CONCURRENCY_KEYS: "true"
      RELAY_INTAKE_HOLD: "true"
  worker:
    environment:
      RELAY_PROFILE: production
      RELAY_CONCURRENCY_KEYS: "true"
      WORKER_CONCURRENCY: "4"
      DATABASE_POOL_MAX: "6"
      RELAY_CLAIM_BATCH: "2"
`,
);
process.env.COMPOSE_FILE = ['compose.yaml', overlay].join(process.platform === 'win32' ? ';' : ':');
process.env.COMPOSE_PROJECT_NAME = 'relay-keys';
const { api, compose, lit, sql } = await import('./drill-helpers.mjs');

const WORLD = process.env.MOCK_WORLD_URL ?? 'http://localhost:9210';
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const runIdOf = (body) => body.run_id ?? body.id ?? body.run?.id;
const seeds = JSON.parse(readFileSync('pack/data/seed_workflows.json', 'utf8')).workflows;

async function world(path, body) {
  const res = await fetch(`${WORLD}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`mock world ${path} -> ${res.status}`);
}

async function waitFor(what, check, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}
const waitSucceeded = (ids, timeoutMs) =>
  waitFor(
    `${ids.length} run(s) to succeed`,
    async () => {
      const statuses = await Promise.all(
        ids.map(async (id) => (await api('GET', `/runs/${id}`)).status),
      );
      const bad = statuses.find((s) => s === 'failed' || s === 'cancelled');
      if (bad) throw new Error(`a run ended ${bad}`);
      return statuses.every((s) => s === 'succeeded');
    },
    timeoutMs,
  );

function duplicationCheck() {
  const r = spawnSync('python3', ['pack/scripts/duplication_check.py', '--url', WORLD], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  const out = `${r.stdout}${r.stderr}`;
  return { code: r.status, out, executed: Number(/executed: (\d+)/.exec(out)?.[1] ?? NaN) };
}
const stepGaps = (ids) =>
  Number(
    sql(`SELECT count(*) FROM (SELECT run_id FROM steps WHERE run_id IN (${ids.map(lit).join(',')})
          GROUP BY run_id HAVING max(step_seq) <> count(*)) g`),
  );

/** Samples every key's leased jobs until stopped; returns the worst key seen against its limit. */
function startSampler() {
  let stop = false;
  let worst = { over: -Infinity, line: 'no keyed lease seen' };
  let samples = 0;
  const done = (async () => {
    while (!stop) {
      const rows = sql(`SELECT concurrency_key, count(*), max(concurrency_limit) FROM jobs
                         WHERE state = 'leased' AND concurrency_key IS NOT NULL
                         GROUP BY concurrency_key`);
      samples += 1;
      for (const row of rows === '' ? [] : rows.split('\n')) {
        const [key, n, limit] = row.split('|');
        const over = Number(n) - Number(limit);
        if (over > worst.over) worst = { over, line: `${key}: ${n} leased, limit ${limit}` };
      }
      await sleep(100);
    }
  })();
  return async () => {
    stop = true;
    await done;
    return { ...worst, samples };
  };
}

async function publishKeyed(seedId, id, concurrency) {
  const seed = seeds.find((w) => w.id === seedId);
  await api('POST', '/workflows', {
    ...seed,
    id,
    name: `${seed.name} (keyed drill)`,
    trigger: { type: 'manual', concurrency },
  });
  await api('POST', `/workflows/${id}/publish`);
}
const start = async (id, input) =>
  runIdOf(await api('POST', `/workflows/${id}/trigger`, { input }));

const results = [];
async function drill(name, fn) {
  if (results.some((r) => r.startsWith('FAIL'))) {
    results.push(`skip  ${name}`);
    return;
  }
  const stopSampler = startSampler();
  try {
    const line = await fn();
    const worst = await stopSampler();
    if (worst.over > 0) throw new Error(`cap exceeded: ${worst.line}`);
    results.push(`pass  ${name}: ${line}; ${worst.samples} samples, worst ${worst.line}`);
  } catch (err) {
    await stopSampler();
    results.push(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

compose('down', '-v');
compose('up', '-d', '--no-build', '--wait');
try {
  const flags = (await api('GET', '/ops/flags')).flags;
  for (const name of ['RELAY_CONCURRENCY_KEYS', 'RELAY_INTAKE_HOLD'])
    if (!flags.some((f) => f.name === name && f.value))
      throw new Error(`${name} is not on in the api`);
  await publishKeyed('wf_slow_fulfillment', 'wf_keys_fulfil', {
    key: '{{trigger.body.customer_email}}',
    limit: 1,
  });
  await publishKeyed('wf_expense_approval', 'wf_keys_expense', { key: 'expenses', limit: 2 });

  await drill('kill -9 while a keyed run holds its lease', async () => {
    await world('/admin/reset');
    // Each send takes 1.5 s, so a lease is held long enough to kill the worker inside one.
    await world('/admin/config', { latency_ms: 1_500 });
    const ids = [];
    for (const order of ['ord_2001', 'ord_2002', 'ord_2003'])
      ids.push(
        await start('wf_keys_fulfil', { order_id: order, customer_email: 'lena@example.com' }),
      );
    await waitFor(
      'a keyed send in flight',
      async () =>
        Number(
          sql(`SELECT count(*) FROM steps WHERE run_id IN (${ids.map(lit).join(',')})
                     AND status = 'dispatching'`),
        ) > 0,
      30_000,
    );
    compose('kill', '-s', 'SIGKILL', 'worker');
    await sleep(3_000);
    compose('start', 'worker');
    await waitSucceeded(ids, 180_000);
    await world('/admin/config', { latency_ms: 0 });
    const reclaims = Number(
      sql(
        `SELECT coalesce(sum(reclaim_count), 0) FROM runs WHERE id IN (${ids.map(lit).join(',')})`,
      ),
    );
    if (reclaims < 1) throw new Error('the kill reclaimed nothing');
    const gaps = stepGaps(ids);
    if (gaps !== 0) throw new Error(`${gaps} run(s) with a step_seq gap`);
    const check = duplicationCheck();
    if (check.code !== 0 || check.executed !== 9) throw new Error(check.out);
    return `3/3 succeeded, reclaims ${reclaims}, executed ${check.executed}, duplicates 0`;
  });

  await drill('two workers, 20 keyed runs', async () => {
    await world('/admin/reset');
    await world('/admin/config', { latency_ms: 300 });
    compose('up', '-d', '--no-build', '--wait', '--scale', 'worker=2', 'worker');
    try {
      const ids = [];
      for (const order of ['ord_2001', 'ord_2002', 'ord_2003'])
        ids.push(
          await start('wf_keys_fulfil', { order_id: order, customer_email: 'lena@example.com' }),
        );
      for (let i = 1; i <= 17; i += 1)
        ids.push(
          await start('wf_keys_expense', {
            employee_email: `keys${i}@example.com`,
            amount_usd: 40,
            description: `Keyed lunch ${i}`,
          }),
        );
      await waitSucceeded(ids, 240_000);
      const mine = new Set(ids);
      const claimers = new Set(
        compose('logs', '--no-color', 'worker')
          .split('\n')
          .filter(
            (l) => l.includes('run claimed') && mine.has(/"run_id":"([^"]+)"/.exec(l)?.[1] ?? ''),
          )
          .map((l) => l.split('|')[0].trim()),
      );
      if (claimers.size < 2) throw new Error(`only ${claimers.size} worker claimed runs`);
      const gaps = stepGaps(ids);
      if (gaps !== 0) throw new Error(`${gaps} run(s) with a step_seq gap`);
      const check = duplicationCheck();
      if (check.code !== 0 || check.executed !== 26) throw new Error(check.out);
      return `20/20 succeeded, ${claimers.size} workers claimed, executed ${check.executed}, duplicates 0`;
    } finally {
      await world('/admin/config', { latency_ms: 0 }).catch(() => undefined);
    }
  });

  await drill('held keyed runs released, kill -9 while one holds its lease', async () => {
    await world('/admin/reset');
    await world('/admin/config', { latency_ms: 1_500 });
    try {
      await api('PUT', '/workflows/wf_keys_fulfil/intake-hold', { reason: 'keyed drill' });
      const ids = [];
      for (const order of ['ord_2001', 'ord_2002', 'ord_2003'])
        ids.push(
          await start('wf_keys_fulfil', { order_id: order, customer_email: 'lena@example.com' }),
        );
      const parked = sql(`SELECT count(*) FROM jobs WHERE run_id IN (${ids.map(lit).join(',')})
                            AND state = 'parked' AND intake_held_at IS NOT NULL
                            AND concurrency_key = 'lena@example.com' AND concurrency_limit = 1`);
      if (Number(parked) !== 3) throw new Error(`${parked}/3 held jobs parked with their key`);
      await api('DELETE', '/workflows/wf_keys_fulfil/intake-hold');
      await waitFor(
        'a released keyed send in flight',
        async () =>
          Number(
            sql(`SELECT count(*) FROM steps WHERE run_id IN (${ids.map(lit).join(',')})
                       AND status = 'dispatching'`),
          ) > 0,
        60_000,
      );
      compose('kill', '-s', 'SIGKILL', 'worker');
      await sleep(3_000);
      compose('start', 'worker');
      await waitSucceeded(ids, 180_000);
      const reclaims = Number(
        sql(
          `SELECT coalesce(sum(reclaim_count), 0) FROM runs WHERE id IN (${ids.map(lit).join(',')})`,
        ),
      );
      if (reclaims < 1) throw new Error('the kill reclaimed nothing');
      const gaps = stepGaps(ids);
      if (gaps !== 0) throw new Error(`${gaps} run(s) with a step_seq gap`);
      const check = duplicationCheck();
      if (check.code !== 0 || check.executed !== 9) throw new Error(check.out);
      return `3/3 parked with their key, released, succeeded, reclaims ${reclaims}, executed ${check.executed}, duplicates 0`;
    } finally {
      await world('/admin/config', { latency_ms: 0 }).catch(() => undefined);
    }
  });
} finally {
  try {
    compose('down', '-v');
  } catch (err) {
    console.error(`dropping the drill stack failed: ${String(err)}`);
  }
}

console.log('\nconcurrency key drills');
for (const r of results) console.log(`  ${r}`);
if (results.length === 0 || results.some((r) => r.startsWith('FAIL'))) process.exit(1);
