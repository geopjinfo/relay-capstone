// REQ-740: the noisy-neighbour baseline before fair-share claiming. Org A floods N due runs at
// once while org B triggers one run a second; real worker processes drain both, and the drill
// reports B's queue wait (due time to claim) at each worker count and how long A took to drain.
// Usage: DATABASE_URL=<a migrated database, as a superuser> pnpm drill:noisy-neighbour
//   [--runs 10000] [--workers 1,3] [--b-interval-ms 1000] [--batch 1000] [--timeout-ms 1800000]
//   [--workspaces default|own]
// Each worker count gets its own two tenants, so phases never share rows and a rerun needs no reset.
// `own` gives each tenant its own org and workspace. Until worker tenancy (REQ-714) lands, the
// worker writes steps into ws_default only, so `default` (both tenants' workflows in ws_default)
// is the mode that runs on main; today's claim reads neither column, so the wait is the same.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { batches, drillOptions, reportRow, waitSummary } from './noisy-neighbour-plan.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKER_ENTRY = fileURLToPath(new URL('../apps/worker/src/main.ts', import.meta.url));
const TICK_MS = 250;
// One step that touches only the mock world, so the measured time is queueing, not the step.
const definition = (id) => ({
  id,
  name: 'Noisy-neighbour drill',
  trigger: { type: 'manual' },
  entry: 'done',
  limits: { max_steps: 5 },
  nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#drill', message: 'x' } }],
});

async function seedTenant(db, tag, side, ownWorkspace) {
  const org = `org_nn_${side}_${tag}`;
  const ws = ownWorkspace ? `ws_nn_${side}_${tag}` : 'ws_default';
  const wf = `wf_nn_${side}_${tag}`;
  if (ownWorkspace) {
    await db.query('INSERT INTO organizations (id, name) VALUES ($1, $1)', [org]);
    await db.query('INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)', [ws, org]);
  }
  // Published as the builder test fixture does, so a run pins version 1 (REQ-220).
  await db.query(
    `WITH w AS (
       INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                              workspace_id)
       VALUES ($1, $1, 'published', $2, now(), 1, $3)
       RETURNING id, workspace_id, definition)
     INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     SELECT workspace_id, id, 1, definition FROM w`,
    [wf, definition(wf), ws],
  );
  return wf;
}

// The columns the trigger's createQueued and enqueue write for a manual run, one row per n.
const ENQUEUE = `
  WITH r AS (
    INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input,
                      current_node_id, trace_id, workspace_id, workflow_version)
    SELECT 'run_' || gen_random_uuid(), w.id, w.definition, 'queued', 'manual',
           jsonb_build_object('n', $2::int + g), w.definition->>'entry',
           replace(gen_random_uuid()::text, '-', ''), w.workspace_id, w.published_version
      FROM workflows w, generate_series(1, $3::int) g
     WHERE w.id = $1
    RETURNING id, workspace_id)
  INSERT INTO jobs (run_id, workspace_id, state, run_at)
  SELECT id, workspace_id, 'ready', now() FROM r`;

function startMockWorld(port) {
  const child = spawn(
    'python3',
    ['-I', '-u', 'pack/scripts/mock_world.py', '--port', String(port)],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  child.stderr.resume();
  return child;
}

async function waitHealthy(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await fetch(`${url}/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`mock world at ${url} never became healthy`);
}

function startWorker(id, databaseUrl, worldUrl) {
  const child = spawn(
    process.execPath,
    ['--conditions=@relay/source', '--import', 'tsx', WORKER_ENTRY],
    {
      cwd: REPO_ROOT,
      // The compose worker's defaults (concurrency 1, claim batch 1), so the baseline is the shipped claim.
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'development',
        LOG_LEVEL: 'info',
        DATABASE_URL: databaseUrl,
        WORKER_ID: id,
        WORKER_METRICS_PORT: '0',
        MOCK_WORLD_URL: worldUrl,
        AI_MODEL: 'alpha-small',
        AI_API_KEY: 'mock-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const tail = [];
  const ready = new Promise((resolve, reject) => {
    const remember = (text) => {
      tail.push(text);
      if (tail.length > 20) tail.shift();
    };
    createInterface({ input: child.stdout }).on('line', (text) => {
      remember(text);
      if (text.includes('"worker profile and flags"')) resolve();
    });
    createInterface({ input: child.stderr }).on('line', remember);
    child.once('exit', (code, signal) =>
      reject(
        new Error(
          `worker ${id} exited (${code ?? signal}) before it was ready\n${tail.join('\n')}`,
        ),
      ),
    );
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return {
    ready,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    },
  };
}

async function counts(db, workflowId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status IN ('succeeded', 'failed', 'cancelled'))::int AS ended,
            count(*) FILTER (WHERE status <> 'succeeded' AND finished_at IS NOT NULL)::int AS bad
       FROM runs WHERE workflow_id = $1`,
    [workflowId],
  );
  return rows[0];
}

async function phase(db, options, workerCount, worldUrl, databaseUrl, log) {
  const { runs, bIntervalMs, batchSize, timeoutMs, ownWorkspaces } = options;
  const tag = `${workerCount}w_${randomUUID().slice(0, 8)}`;
  const a = await seedTenant(db, tag, 'a', ownWorkspaces);
  const b = await seedTenant(db, tag, 'b', ownWorkspaces);
  const workers = Array.from({ length: workerCount }, (_, i) =>
    startWorker(`nn-${tag}-${i + 1}`, databaseUrl, worldUrl),
  );
  try {
    await Promise.all(workers.map((w) => w.ready));
    for (const [offset, size] of batches(runs, batchSize))
      await db.query(ENQUEUE, [a, offset, size]);
    log(`phase ${workerCount} worker(s): ${runs} A runs due, B triggering every ${bIntervalMs} ms`);

    const deadline = Date.now() + timeoutMs;
    let next = Date.now();
    let bTriggered = 0;
    for (;;) {
      if (Date.now() > deadline)
        throw new Error(`phase ${workerCount} did not drain in ${timeoutMs} ms`);
      if (Date.now() >= next) {
        // Same statement as the flood, one row: B's runs take the path A's did.
        await db.query(ENQUEUE, [b, bTriggered, 1]);
        bTriggered += 1;
        next += bIntervalMs;
      }
      const aNow = await counts(db, a);
      if (aNow.ended === aNow.total) break;
      await sleep(Math.min(TICK_MS, Math.max(0, next - Date.now())));
    }
    for (;;) {
      const bNow = await counts(db, b);
      if (bNow.ended === bNow.total) break;
      if (Date.now() > deadline) throw new Error(`B's last runs did not end in ${timeoutMs} ms`);
      await sleep(TICK_MS);
    }
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
  }

  for (const wf of [a, b]) {
    const { bad } = await counts(db, wf);
    if (bad > 0) throw new Error(`${bad} runs of ${wf} did not succeed`);
  }
  // Wait is claim time (runs.started_at) less due time (created_at, the same now() as run_at).
  const { rows: waits } = await db.query(
    `SELECT extract(epoch FROM started_at - created_at) * 1000 AS ms
       FROM runs WHERE workflow_id = $1 ORDER BY created_at`,
    [b],
  );
  const { rows: drain } = await db.query(
    `SELECT extract(epoch FROM max(finished_at) - min(created_at)) * 1000 AS ms
       FROM runs WHERE workflow_id = $1`,
    [a],
  );
  const drainMs = Number(drain[0].ms);
  return {
    workers: workerCount,
    runs,
    b: waitSummary(waits.map((row) => Number(row.ms))),
    a: { drainMs, perSecond: runs / (drainMs / 1000) },
  };
}

/** Runs every phase in order and returns one report per worker count. */
export async function runDrill(options, databaseUrl, { worldPort = 9219, log = console.log } = {}) {
  const worldUrl = `http://127.0.0.1:${worldPort}`;
  const world = startMockWorld(worldPort);
  const db = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    await waitHealthy(worldUrl, 15_000);
    const reports = [];
    for (const count of options.workers) {
      reports.push(await phase(db, options, count, worldUrl, databaseUrl, log));
    }
    return reports;
  } finally {
    await db.end();
    world.kill('SIGTERM');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const { values } = parseArgs({
      // pnpm 9 passes a `--` separator through, so a leading one is dropped.
      args: argv[0] === '--' ? argv.slice(1) : argv,
      options: {
        runs: { type: 'string' },
        workers: { type: 'string' },
        'b-interval-ms': { type: 'string' },
        batch: { type: 'string' },
        'timeout-ms': { type: 'string' },
        workspaces: { type: 'string' },
        'world-port': { type: 'string', default: '9219' },
      },
    });
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error('set DATABASE_URL to a migrated database');
    const reports = await runDrill(drillOptions(values), databaseUrl, {
      worldPort: Number(values['world-port']),
    });
    console.log('| Workers | A runs | B runs | B p50 | B p95 | B max | A drain | A runs/s |');
    console.log('|---|---|---|---|---|---|---|---|');
    for (const report of reports) console.log(reportRow(report));
    console.log(JSON.stringify(reports));
  } catch (error) {
    console.error(`FAIL REQ-740 ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
