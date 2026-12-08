// REQ-385 drills with RELAY_INTAKE_HOLD on (D-1699, D-1760): the core compose stack under the
// production profile, its own compose project, and copies of two pack workflows.
//   1. kill -9 of the only worker while one workflow's held backlog waits and another
//      workflow's runs execute, then a restart and the release;
//   2. two workers, a hold, 20 runs triggered while held, then the release.
// Held runs must stay parked and never claimed until the release, and each drill ends with the
// pack's duplication check.
// Usage: build relay-api:local and relay-worker:local from this tree (as gate:graded does), then
//   RELAY_DEMO_TOKEN=... node scripts/intake-hold-drill.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.RELAY_DEMO_TOKEN) throw new Error('set RELAY_DEMO_TOKEN');
// The helpers' `docker compose` calls read both files from COMPOSE_FILE.
const overlay = join(mkdtempSync(join(tmpdir(), 'relay-hold-')), 'compose.hold.yaml');
writeFileSync(
  overlay,
  `services:
  migrate:
    environment: { RELAY_PROFILE: production, RELAY_SEED_DEMO: "true" }
  api:
    environment:
      RELAY_PROFILE: production
      RELAY_DEMO_TOKEN_DISABLED: "false"
      RELAY_INTAKE_HOLD: "true"
  worker:
    environment:
      RELAY_PROFILE: production
      WORKER_CONCURRENCY: "4"
      DATABASE_POOL_MAX: "6"
      RELAY_CLAIM_BATCH: "2"
`,
);
process.env.COMPOSE_FILE = ['compose.yaml', overlay].join(process.platform === 'win32' ? ';' : ':');
process.env.COMPOSE_PROJECT_NAME = 'relay-hold';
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

/** Fails unless every one of `ids` is still queued, never started, parked, held and unclaimed. */
function assertHeld(ids) {
  const bad = Number(
    sql(`SELECT count(*) FROM jobs j JOIN runs r ON r.id = j.run_id
          WHERE j.run_id IN (${ids.map(lit).join(',')})
            AND NOT (j.state = 'parked' AND j.intake_held_at IS NOT NULL AND j.claims = 0
                     AND r.status = 'queued' AND r.started_at IS NULL)`),
  );
  if (bad !== 0) throw new Error(`${bad} of ${ids.length} held run(s) moved before the release`);
}

/** Samples held jobs every 100 ms; any held job leased or claimed fails the drill. */
function startSampler() {
  let stop = false;
  let leakedHeld = 0;
  let samples = 0;
  const done = (async () => {
    while (!stop) {
      leakedHeld = Math.max(
        leakedHeld,
        Number(
          sql(`SELECT count(*) FROM jobs WHERE intake_held_at IS NOT NULL
                 AND (state NOT IN ('parked', 'done') OR claims > 0)`),
        ),
      );
      samples += 1;
      await sleep(100);
    }
  })();
  return async () => {
    stop = true;
    await done;
    return { leakedHeld, samples };
  };
}

async function publishCopy(seedId, id) {
  const seed = seeds.find((w) => w.id === seedId);
  await api('POST', '/workflows', {
    ...seed,
    id,
    name: `${seed.name} (hold drill)`,
    trigger: { type: 'manual' },
  });
  await api('POST', `/workflows/${id}/publish`);
}
const start = async (id, input) =>
  runIdOf(await api('POST', `/workflows/${id}/trigger`, { input }));
const expense = (i) => ({
  employee_email: `hold${i}@example.com`,
  amount_usd: 40,
  description: `Held lunch ${i}`,
});
const hold = (id) => api('PUT', `/workflows/${id}/intake-hold`, { reason: 'drill' });
const release = (id) => api('DELETE', `/workflows/${id}/intake-hold`);

const results = [];
async function drill(name, fn) {
  if (results.some((r) => r.startsWith('FAIL'))) {
    results.push(`skip  ${name}`);
    return;
  }
  const stopSampler = startSampler();
  try {
    const line = await fn();
    const { leakedHeld, samples } = await stopSampler();
    if (leakedHeld > 0) throw new Error(`${leakedHeld} held job(s) were claimed`);
    results.push(`pass  ${name}: ${line}; ${samples} samples, 0 held jobs claimed`);
  } catch (err) {
    await stopSampler();
    results.push(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

compose('down', '-v');
compose('up', '-d', '--no-build', '--wait');
try {
  const flags = (await api('GET', '/ops/flags')).flags;
  if (!flags.some((f) => f.name === 'RELAY_INTAKE_HOLD' && f.value))
    throw new Error('RELAY_INTAKE_HOLD is not on in the api');
  await publishCopy('wf_expense_approval', 'wf_hold_expense');
  await publishCopy('wf_slow_fulfillment', 'wf_hold_fulfil');

  await drill('kill -9 while a held backlog waits and another workflow runs', async () => {
    await world('/admin/reset');
    // Each send takes 1.5 s, so a lease is held long enough to kill the worker inside one.
    await world('/admin/config', { latency_ms: 1_500 });
    try {
      const placed = await hold('wf_hold_expense');
      if (placed.held !== true) throw new Error('the hold was not placed');
      const held = [];
      for (let i = 1; i <= 6; i += 1) held.push(await start('wf_hold_expense', expense(i)));
      const running = [];
      for (const order of ['ord_2001', 'ord_2002', 'ord_2003'])
        running.push(
          await start('wf_hold_fulfil', { order_id: order, customer_email: 'lena@example.com' }),
        );
      await waitFor(
        'a send in flight on the other workflow',
        async () =>
          Number(
            sql(`SELECT count(*) FROM steps WHERE run_id IN (${running.map(lit).join(',')})
                   AND status = 'dispatching'`),
          ) > 0,
        30_000,
      );
      compose('kill', '-s', 'SIGKILL', 'worker');
      await sleep(3_000);
      compose('start', 'worker');
      await waitSucceeded(running, 180_000);
      assertHeld(held);
      const released = await release('wf_hold_expense');
      if (released.runs_released !== held.length)
        throw new Error(`released ${released.runs_released}, not ${held.length}`);
      await waitSucceeded(held, 180_000);
      const all = [...held, ...running];
      const reclaims = Number(
        sql(
          `SELECT coalesce(sum(reclaim_count), 0) FROM runs WHERE id IN (${running.map(lit).join(',')})`,
        ),
      );
      if (reclaims < 1) throw new Error('the kill reclaimed nothing');
      const gaps = stepGaps(all);
      if (gaps !== 0) throw new Error(`${gaps} run(s) with a step_seq gap`);
      const check = duplicationCheck();
      // Three sends per fulfilment run, one per expense run.
      if (check.code !== 0 || check.executed !== 15) throw new Error(check.out);
      return `held 6/6 parked through the kill, released 6, 9/9 succeeded, reclaims ${reclaims}, executed ${check.executed}, duplicates 0`;
    } finally {
      await world('/admin/config', { latency_ms: 0 }).catch(() => undefined);
    }
  });

  await drill('two workers, hold, 20 runs, release', async () => {
    await world('/admin/reset');
    await world('/admin/config', { latency_ms: 300 });
    compose('up', '-d', '--no-build', '--wait', '--scale', 'worker=2', 'worker');
    try {
      await hold('wf_hold_expense');
      const ids = [];
      for (let i = 1; i <= 20; i += 1) ids.push(await start('wf_hold_expense', expense(100 + i)));
      // Two workers polling for 5 s must take none of them.
      await sleep(5_000);
      assertHeld(ids);
      const released = await release('wf_hold_expense');
      if (released.runs_released !== 20) throw new Error(`released ${released.runs_released}`);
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
      if (check.code !== 0 || check.executed !== 20) throw new Error(check.out);
      return `20/20 held then released, 20/20 succeeded, ${claimers.size} workers claimed, executed ${check.executed}, duplicates 0`;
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

console.log('\nintake hold drills');
for (const r of results) console.log(`  ${r}`);
if (results.length === 0 || results.some((r) => r.startsWith('FAIL'))) process.exit(1);
