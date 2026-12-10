// REQ-740: the noisy-neighbour baseline before fair-share claiming. Org A floods N due runs at
// once while org B triggers one run a second; real worker processes drain both, and the drill
// reports B's queue wait (due time to claim) at each worker count and how long A took to drain.
// Usage: DATABASE_URL=<a migrated database, as a superuser> pnpm drill:noisy-neighbour
//   [--runs 10000] [--workers 1,3] [--b-interval-ms 1000] [--batch 1000] [--timeout-ms 1800000]
//   [--workspaces own|default] [--claim default|fair] [--org-cap N]
//   [--profile graded|production] [--kill]
// Each worker count gets its own two tenants, so phases never share rows. A phase that stops early
// deletes its unfinished jobs, and the drill refuses to start while any job is due, so leftovers
// from a killed run can't be claimed ahead of the next run's flood.
// `own` (the default) gives each tenant its own org and workspace; the worker sets each job's
// workspace on its first fence (REQ-714), so steps land in the run's workspace. `default` puts both
// tenants' workflows in ws_default, the mode E-033 ran in before REQ-714 (D-2102, D-2110).
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import {
  batches,
  drillOptions,
  portOption,
  reportRow,
  waitSummary,
  workerClaimEnv,
} from './noisy-neighbour-plan.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKER_ENTRY = fileURLToPath(new URL('../apps/worker/src/main.ts', import.meta.url));
const TICK_MS = 250;
const FETCH_TIMEOUT_MS = 10_000;
const WORLD_START_MS = 15_000;
const WORKER_READY_MS = 60_000;
const STOP_GRACE_MS = 10_000;
// Printed by mock_world.py only once its socket is bound (pack/scripts/mock_world.py main()).
const WORLD_BANNER = 'Mock world on http://localhost:';
// One step that touches only the mock world, so the measured time is queueing, not the step.
// Each run's message names its workflow and input, so the duplication check, which groups side
// effects by payload, counts one per run (REQ-742's kill -9 phase).
const definition = (id) => ({
  id,
  name: 'Noisy-neighbour drill',
  trigger: { type: 'manual' },
  entry: 'done',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'done',
      type: 'notify',
      params: { channel: 'chat', to: `#${id}`, message: '{{trigger.body.n}}' },
    },
  ],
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

/** Kills a child with SIGTERM, then SIGKILL if it is still there after the grace period. */
async function stopChild(child, exited) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
  await exited;
  clearTimeout(timer);
}

function exitPromise(child) {
  return new Promise((resolve) => {
    child.once('exit', resolve);
    // A spawn that fails (ENOENT) emits error and never exit.
    child.once('error', resolve);
  });
}

/**
 * Starts python on `port` and resolves once this child has printed its bound banner and answers
 * /health. Ownership comes from the banner, never from a health check another server could answer:
 * a stale mock world on the port makes our child exit with EADDRINUSE, which fails the drill.
 */
async function startMockWorld(port) {
  const child = spawn(
    'python3',
    ['-I', '-u', 'pack/scripts/mock_world.py', '--port', String(port)],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = exitPromise(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (b) => {
    if (out.length < 4096) out += b.toString('utf8');
  });
  child.stderr.on('data', (b) => {
    if (err.length < 4096) err += b.toString('utf8');
  });
  const world = { child, stop: () => stopChild(child, exited) };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error(`mock world did not bind port ${port} in ${WORLD_START_MS} ms\n${err}`)),
        WORLD_START_MS,
      );
      const check = () => {
        if (!out.includes(WORLD_BANNER)) return;
        clearTimeout(timer);
        resolve();
      };
      child.stdout.on('data', check);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`mock world did not start: ${error.message}`));
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(`mock world exited (${code ?? signal}) before binding port ${port}\n${err}`),
        );
      });
    });
    await waitHealthy(`http://127.0.0.1:${port}`, WORLD_START_MS);
    return world;
  } catch (error) {
    await world.stop();
    throw error;
  }
}

async function waitHealthy(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await fetch(`${url}/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`mock world at ${url} never became healthy`);
}

function startWorker(id, databaseUrl, worldUrl, claimEnv) {
  const child = spawn(
    process.execPath,
    ['--conditions=@relay/source', '--import', 'tsx', WORKER_ENTRY],
    {
      cwd: REPO_ROOT,
      // The compose worker's defaults (concurrency 1, claim batch 1); --claim fair and --profile add only their env.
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
        ...claimEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const tail = [];
  const remember = (text) => {
    tail.push(text);
    if (tail.length > 20) tail.shift();
  };
  const exited = exitPromise(child);
  let gone;
  child.once('exit', (code, signal) => {
    gone = `worker ${id} exited (${code ?? signal})\n${tail.join('\n')}`;
  });
  child.once('error', (error) => {
    gone = `worker ${id} did not start: ${error.message}`;
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker ${id} was not ready in ${WORKER_READY_MS} ms\n${tail.join('\n')}`));
    }, WORKER_READY_MS);
    createInterface({ input: child.stdout }).on('line', (text) => {
      remember(text);
      if (text.includes('"worker profile and flags"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    createInterface({ input: child.stderr }).on('line', remember);
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`${gone ?? `worker ${id} exited`} before it was ready`));
    });
  });
  // Rejections after ready (or after another worker failed first) are read through `gone`.
  ready.catch(() => undefined);
  return {
    ready,
    /** Why the worker is gone, or undefined while it runs. */
    gone: () => gone,
    stop: () => stopChild(child, exited),
    /** kill -9 with no warning, as a crash would; resolves once the process is gone. */
    crash: () => {
      child.kill('SIGKILL');
      return exited;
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

/** Throws when any run of the given workflows ended other than succeeded (REQ-740). */
export async function checkRunsSucceeded(db, workflowIds) {
  for (const wf of workflowIds) {
    const { bad } = await counts(db, wf);
    if (bad > 0) throw new Error(`${bad} runs of ${wf} did not succeed`);
  }
}

/** Refuses to start while any job is due or leased: it would be claimed ahead of the flood. */
async function checkQueueEmpty(db) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE r.workflow_id LIKE 'wf\\_nn\\_%')::int AS drill
       FROM jobs j JOIN runs r ON r.id = j.run_id
      WHERE j.state = 'leased' OR (j.state = 'ready' AND j.run_at <= now())`,
  );
  const { n, drill } = rows[0];
  if (n > 0)
    throw new Error(
      `${n} jobs are already due or leased (${drill} from an earlier drill), so they would skew the ` +
        `baseline; let them drain or delete them (DELETE FROM jobs j USING runs r WHERE ` +
        `j.run_id = r.id AND r.workflow_id LIKE 'wf\\_nn\\_%' AND j.state <> 'done')`,
    );
}

/** Deletes the unfinished jobs of a phase that stopped early, so the next run can't claim them. */
async function dropUnfinished(db, workflowIds) {
  await db.query(
    `DELETE FROM jobs j USING runs r
      WHERE j.run_id = r.id AND r.workflow_id = ANY($1) AND j.state <> 'done'`,
    [workflowIds],
  );
}

function checkAlive(workers, world) {
  if (world.child.exitCode !== null || world.child.signalCode !== null)
    throw new Error(`mock world exited (${world.child.exitCode ?? world.child.signalCode})`);
  for (const w of workers) {
    const gone = w.gone();
    if (gone) throw new Error(gone);
  }
}

async function phase(db, options, workerCount, world, databaseUrl, log) {
  const worldUrl = world.url;
  const { runs, bIntervalMs, batchSize, timeoutMs, ownWorkspaces } = options;
  const tag = `${workerCount}w_${randomUUID().slice(0, 8)}`;
  const a = await seedTenant(db, tag, 'a', ownWorkspaces);
  const b = await seedTenant(db, tag, 'b', ownWorkspaces);
  const workers = Array.from({ length: workerCount }, (_, i) =>
    startWorker(`nn-${tag}-${i + 1}`, databaseUrl, worldUrl, workerClaimEnv(options)),
  );
  let drained = false;
  try {
    await Promise.all(workers.map((w) => w.ready));
    for (const [offset, size] of batches(runs, batchSize))
      await db.query(ENQUEUE, [a, offset, size]);
    log(`phase ${workerCount} worker(s): ${runs} A runs due, B triggering every ${bIntervalMs} ms`);

    const deadline = Date.now() + timeoutMs;
    let next = Date.now();
    let bTriggered = 0;
    let crashed = false;
    for (;;) {
      if (Date.now() > deadline)
        throw new Error(`phase ${workerCount} did not drain in ${timeoutMs} ms`);
      checkAlive(workers, world);
      if (Date.now() >= next) {
        // Same statement as the flood, one row: B's runs take the path A's did.
        await db.query(ENQUEUE, [b, bTriggered, 1]);
        bTriggered += 1;
        next += bIntervalMs;
      }
      const aNow = await counts(db, a);
      if (aNow.ended === aNow.total) break;
      if (options.kill && !crashed && aNow.ended * 3 >= aNow.total) {
        // A third of the flood in: crash one worker mid-lease and start its replacement, so its
        // leases are reclaimed under the claim being measured.
        crashed = true;
        await workers[0].crash();
        log(`phase ${workerCount} worker(s): kill -9 of worker 1 at ${aNow.ended} A runs ended`);
        const replacement = startWorker(
          `nn-${tag}-r1`,
          databaseUrl,
          worldUrl,
          workerClaimEnv(options),
        );
        workers[0] = replacement;
        await replacement.ready;
      }
      await sleep(Math.min(TICK_MS, Math.max(0, next - Date.now())));
    }
    for (;;) {
      const bNow = await counts(db, b);
      if (bNow.ended === bNow.total) break;
      if (Date.now() > deadline) throw new Error(`B's last runs did not end in ${timeoutMs} ms`);
      checkAlive(workers, world);
      await sleep(TICK_MS);
    }
    drained = true;
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
    if (!drained)
      await dropUnfinished(db, [a, b]).catch((error) =>
        log(`could not delete the unfinished jobs of ${a} and ${b}: ${error.message}`),
      );
  }

  await checkRunsSucceeded(db, [a, b]);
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

/** Every side effect the phases sent hit the mock world once, kill -9 included (REQ-742). */
function duplicationCheck(worldUrl, log) {
  const check = spawnSync('python3', ['pack/scripts/duplication_check.py', '--url', worldUrl], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const out = `${check.stdout ?? ''}${check.stderr ?? ''}`.trim();
  if (check.status !== 0) throw new Error(`duplication_check failed after kill -9:\n${out}`);
  log(`duplication_check after kill -9: ${out.split('\n').at(-1)}`);
}

/** Runs every phase in order and returns one report per worker count. */
export async function runDrill(options, databaseUrl, { worldPort = 9219, log = console.log } = {}) {
  // statement_timeout: a stuck query fails the drill instead of hanging it.
  const db = new pg.Pool({ connectionString: databaseUrl, max: 2, statement_timeout: 60_000 });
  try {
    await checkQueueEmpty(db);
    const started = await startMockWorld(worldPort);
    const world = { ...started, url: `http://127.0.0.1:${worldPort}` };
    try {
      const reports = [];
      for (const count of options.workers) {
        reports.push(await phase(db, options, count, world, databaseUrl, log));
      }
      if (options.kill) duplicationCheck(world.url, log);
      return reports;
    } finally {
      await world.stop();
    }
  } finally {
    await db.end();
  }
}

/** The command line: prints the table and one JSON line, or `FAIL REQ-740 ...`; returns the exit code. */
export async function main(
  argv,
  env,
  { drill = runDrill, out = console.log, err = console.error } = {},
) {
  try {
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
        claim: { type: 'string' },
        profile: { type: 'string' },
        'org-cap': { type: 'string' },
        kill: { type: 'boolean' },
        'world-port': { type: 'string', default: '9219' },
      },
    });
    const options = drillOptions(values);
    const worldPort = portOption(values['world-port']);
    const databaseUrl = env.DATABASE_URL;
    if (!databaseUrl) throw new Error('set DATABASE_URL to a migrated database');
    const reports = await drill(options, databaseUrl, { worldPort, log: out });
    out('| Workers | A runs | B runs | B p50 | B p95 | B max | A drain | A runs/s |');
    out('|---|---|---|---|---|---|---|---|');
    for (const report of reports) out(reportRow(report));
    out(JSON.stringify(reports));
    return 0;
  } catch (error) {
    err(`FAIL REQ-740 ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
