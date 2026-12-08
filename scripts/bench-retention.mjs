// REQ-589: `pnpm bench:retention`. Times the REQ-267 retention purge on a large history before
// anyone partitions run tables (D-1702). For each size it starts a fresh Postgres (the compose
// image), migrates it, seeds finished runs with a fixed number of steps each, then runs the real
// purge batches (createPurgeRepository, as superuser: no audit row, no approvals or change feed
// rows to cascade) over the expired half: the first half of it alone, measuring WAL and full-page
// images, the rest while writer connections keep stepping live runs, measuring their latency.
// It prints one row per size. Needs Docker; binds a free local port only.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { createDb, createPurgeRepository, migrate } from '@relay/db';

const IMAGE =
  'postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d';

const argv = process.argv.slice(2);
const { values: opt } = parseArgs({
  args: argv[0] === '--' ? argv.slice(1) : argv,
  options: {
    // Total steps per arm; runs = steps / steps-per-run.
    steps: { type: 'string', default: '1000000,5000000' },
    'steps-per-run': { type: 'string', default: '10' },
    batch: { type: 'string', default: '500' },
    // Share of the seeded runs old enough to purge; the rest stay, as a live history would.
    'expired-share': { type: 'string', default: '0.5' },
    writers: { type: 'string', default: '4' },
    out: { type: 'string' },
  },
});

function fail(message) {
  console.error(`bench:retention: ${message}`);
  process.exit(2);
}
const positive = (name, raw) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) fail(`--${name} must be a positive integer, got ${raw}`);
  return n;
};
const sizes = opt.steps.split(',').map((s) => positive('steps', s.trim()));
const perRun = positive('steps-per-run', opt['steps-per-run']);
const batch = positive('batch', opt.batch);
const writers = positive('writers', opt.writers);
const share = Number(opt['expired-share']);
if (!(share > 0 && share <= 1)) fail('--expired-share must be in (0, 1]');

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

// Containers still running, removed on any exit path, Ctrl-C included.
const containers = new Set();
function removeContainer(id) {
  if (!containers.delete(id)) return;
  try {
    docker('rm', '-f', id);
  } catch (err) {
    console.error(`bench:retention: could not remove container ${id}: ${String(err)}`);
  }
}
process.on('exit', () => {
  for (const id of [...containers]) removeContainer(id);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

async function startPostgres() {
  const password = randomBytes(12).toString('hex');
  const id = docker(
    'run',
    '-d',
    '--rm',
    '-e',
    `POSTGRES_PASSWORD=${password}`,
    '-e',
    'POSTGRES_USER=relay',
    '-e',
    'POSTGRES_DB=relay',
    '-p',
    '127.0.0.1::5432',
    '--shm-size=512m',
    IMAGE,
    '-c',
    'shared_buffers=512MB',
    '-c',
    'max_wal_size=4GB',
  );
  containers.add(id);
  const port = docker('port', id, '5432/tcp').split('\n')[0].split(':').pop();
  const url = `postgres://relay:${password}@127.0.0.1:${port}/relay`;
  for (let i = 0; i < 120; i++) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      return { id, url };
    } catch {
      await c.end().catch(() => {});
      await sleep(500);
    }
  }
  removeContainer(id);
  fail('postgres did not start');
}

// Finished runs, `perRun` succeeded steps each, as the worker leaves them. Steps are written step
// number first across a chunk of runs, so a run's steps sit on different pages, as concurrent
// runs' steps do in production; a per-run order would make the purge's deletes unrealistically
// contiguous.
async function seed(client, runs) {
  await client.query(`INSERT INTO workflows (id, name, status, definition)
    VALUES ('wf_bench', 'Bench', 'draft', '{"id":"wf_bench","name":"Bench","trigger":{"type":"manual"},"entry":"a","limits":{"max_steps":50},"nodes":[]}')`);
  const chunk = 50_000;
  for (let from = 0; from < runs; from += chunk) {
    const to = Math.min(runs, from + chunk) - 1;
    // Expired runs finished 40 to 70 days ago, the rest within the last 20 days.
    await client.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input,
         steps_executed, created_at, started_at, finished_at)
       SELECT 'run_b' || g, 'wf_bench', '{}'::jsonb, 'succeeded', 'manual',
              jsonb_build_object('order_id', 'ord_' || g), $3,
              t, t, t + interval '2 seconds'
         FROM generate_series($1::int, $2::int) g,
              LATERAL (SELECT CASE WHEN g < $4 THEN now() - interval '70 days' + (g * interval '1 second' * 30 * 86400 / GREATEST($4, 1))
                                   ELSE now() - interval '20 days' + ((g - $4) * interval '1 second' * 19 * 86400 / GREATEST($5 - $4, 1)) END AS t) x`,
      [from, to, perRun, Math.floor(runs * share), runs],
    );
    await client.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, resolved_input, output,
         idempotency_key, started_at, finished_at, duration_ms)
       SELECT 'run_b' || g, s, 'n' || s, 'http_request', 'succeeded',
              jsonb_build_object('url', 'https://world.example/orders/' || g),
              jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'id', g)),
              'run_b' || g || ':' || s, now(), now(), 12
         FROM generate_series(1, $3::int) s, generate_series($1::int, $2::int) g
        ORDER BY s, g`,
      [from, to, perRun],
    );
    await client.query(
      `INSERT INTO jobs (run_id, state) SELECT 'run_b' || g, 'done' FROM generate_series($1::int, $2::int) g`,
      [from, to],
    );
  }
  await client.query('VACUUM ANALYZE runs, steps, jobs');
}

// Live runs the writers keep stepping: per transaction a jobs update (unfenced: a bench has no
// competing worker), a step insert and a runs update, the shape of a worker's result write.
async function seedLive(client, n) {
  await client.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, started_at)
     SELECT 'run_live' || g, 'wf_bench', '{}'::jsonb, 'running', 'manual', now()
       FROM generate_series(1, $1::int) g`,
    [n],
  );
  await client.query(
    `INSERT INTO jobs (run_id, state, lease_owner, lease_expires_at)
     SELECT 'run_live' || g, 'leased', 'bench', now() + interval '1 hour' FROM generate_series(1, $1::int) g`,
    [n],
  );
}

// Nearest rank.
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

// step_seq per live run, kept across the idle and the purge phase.
const seqs = new Map();

// Never rejects: a failed writer stops every writer of its phase and reports the error.
async function writer(url, index, stop) {
  const c = new pg.Client({ connectionString: url });
  const lat = [];
  let seq = seqs.get(index) ?? 0;
  const run = `run_live${String(index + 1)}`;
  try {
    await c.connect();
    while (!stop.done) {
      seq++;
      const t0 = performance.now();
      await c.query('BEGIN');
      await c.query(
        'UPDATE jobs SET lease_version = lease_version + 1, updated_at = now() WHERE run_id = $1',
        [run],
      );
      await c.query(
        `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, idempotency_key, finished_at, duration_ms)
         VALUES ($1, $2, 'n', 'http_request', 'succeeded', '{"ok":true}', $3, now(), 3)`,
        [run, seq, `${run}:${String(seq)}`],
      );
      await c.query('UPDATE runs SET steps_executed = $2 WHERE id = $1', [run, seq]);
      await c.query('COMMIT');
      lat.push(performance.now() - t0);
    }
  } catch (err) {
    stop.done = true;
    stop.error ??= err;
  } finally {
    seqs.set(index, seq);
    await c.end().catch(() => {});
  }
  return lat;
}

function startWriters(url) {
  const stop = { done: false, error: undefined };
  const all = Promise.all(Array.from({ length: writers }, (_, i) => writer(url, i, stop)));
  return {
    async finish() {
      stop.done = true;
      const lat = (await all).flat().sort((a, b) => a - b);
      if (stop.error !== undefined) throw stop.error;
      return lat;
    },
  };
}

// WAL position and Postgres checkpoints so far.
async function walMark(client) {
  const r = (
    await client.query(
      `SELECT pg_current_wal_lsn() AS lsn,
              (SELECT checkpoints_timed + checkpoints_req FROM pg_stat_bgwriter) AS cps`,
    )
  ).rows[0];
  return { lsn: r.lsn, checkpoints: Number(r.cps) };
}

// WAL since `mark`, read from the WAL itself (pg_walinspect), so full-page image bytes are exact and
// cover only that range, whatever the other backends' statistics have flushed.
async function walSince(client, mark) {
  const now = await walMark(client);
  const r = (
    await client.query(
      `SELECT COALESCE(sum(combined_size), 0) AS bytes, COALESCE(sum(fpi_size), 0) AS fpi_bytes
         FROM pg_get_wal_stats($1::pg_lsn, $2::pg_lsn)`,
      [mark.lsn, now.lsn],
    )
  ).rows[0];
  return {
    bytes: Number(r.bytes),
    fpiBytes: Number(r.fpi_bytes),
    checkpoints: now.checkpoints - mark.checkpoints,
  };
}

// Purge batches until `target` runs are gone or the backlog is; times the batches that deleted.
async function purgeUntil(db, target) {
  const batchMs = [];
  let purged = 0;
  const t0 = performance.now();
  while (purged < target) {
    const b0 = performance.now();
    const b = await db
      .transaction()
      .execute((tx) => createPurgeRepository(tx).purgeBatch(30, batch));
    if (b.purged > 0) batchMs.push(performance.now() - b0);
    purged += b.purged;
    if (!b.full || b.purged === 0) break;
  }
  return { purged, seconds: (performance.now() - t0) / 1000, batchMs };
}

const ms = (v) => (v === null ? null : Number(v.toFixed(2)));

async function arm(totalSteps) {
  const runs = Math.ceil(totalSteps / perRun);
  const expired = Math.floor(runs * share);
  seqs.clear();
  const { id, url } = await startPostgres();
  let admin;
  let db;
  try {
    await migrate({ databaseUrl: url, log: () => {} });
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const version = (await admin.query('SHOW server_version')).rows[0].server_version;
    const seedStart = performance.now();
    await seed(admin, runs);
    await seedLive(admin, writers);
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_walinspect');
    const seedSeconds = (performance.now() - seedStart) / 1000;
    const stepsBefore = Number((await admin.query('SELECT count(*) AS n FROM steps')).rows[0].n);
    db = createDb(new pg.Pool({ connectionString: url, max: 2 }));
    // The purge-alone phase starts right after a checkpoint (below), so full-page images
    // compare across sizes.
    await admin.query('CHECKPOINT');

    // Phase one: writers alone for 10 s (their latency and WAL rate), then the purge alone over
    // the first half of the backlog (its own WAL, full-page images and batch times).
    const idleMark = await walMark(admin);
    const idleWriters = startWriters(url);
    const idleT0 = performance.now();
    await sleep(10_000);
    const idleLat = await idleWriters.finish();
    const idleSeconds = (performance.now() - idleT0) / 1000;
    const idleWal = await walSince(admin, idleMark);
    await admin.query('CHECKPOINT');
    const aloneMark = await walMark(admin);
    const alone = await purgeUntil(db, Math.floor(expired / 2));
    const aloneWal = await walSince(admin, aloneMark);

    // Phase two: the rest of the backlog with the writers running.
    const busyMark = await walMark(admin);
    const busyWriters = startWriters(url);
    // Stop the writers whatever the purge did; the purge's own error wins.
    const purgeOut = await purgeUntil(db, Number.MAX_SAFE_INTEGER).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const writersOut = await busyWriters.finish().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    if ('error' in purgeOut) throw purgeOut.error;
    if ('error' in writersOut) throw writersOut.error;
    const busy = { ...purgeOut.value, lat: writersOut.value };
    const busyWal = await walSince(admin, busyMark);

    // Backends flush their table stats about once a second.
    await sleep(2000);
    const stats = (
      await admin.query(
        `SELECT relname, n_dead_tup, autovacuum_count FROM pg_stat_user_tables
          WHERE relname IN ('runs', 'steps', 'jobs')`,
      )
    ).rows;
    const stepsAfter = Number((await admin.query('SELECT count(*) AS n FROM steps')).rows[0].n);
    const vacStart = performance.now();
    await admin.query('VACUUM steps');
    const vacuumSeconds = (performance.now() - vacStart) / 1000;

    const purged = alone.purged + busy.purged;
    const seconds = alone.seconds + busy.seconds;
    const batches = [...alone.batchMs, ...busy.batchMs].sort((a, b) => a - b);
    const aloneBatches = [...alone.batchMs].sort((a, b) => a - b);
    const busyBatches = [...busy.batchMs].sort((a, b) => a - b);
    const busyLat = busy.lat;
    return {
      postgres: version,
      steps_seeded: stepsBefore,
      runs_seeded: runs,
      steps_per_run: perRun,
      batch,
      seed_seconds: Math.round(seedSeconds),
      runs_purged: purged,
      steps_left: stepsAfter,
      purge_seconds: Number(seconds.toFixed(1)),
      runs_per_second: Math.round(purged / seconds),
      steps_per_second: Math.round((purged * perRun) / seconds),
      batch_ms_p50: Math.round(percentile(batches, 50)),
      batch_ms_p99: Math.round(percentile(batches, 99)),
      alone: {
        runs_purged: alone.purged,
        seconds: Number(alone.seconds.toFixed(1)),
        batch_ms_p50: Math.round(percentile(aloneBatches, 50)),
        batch_ms_p99: Math.round(percentile(aloneBatches, 99)),
        wal_mb: Math.round(aloneWal.bytes / 1e6),
        wal_bytes_per_step: Math.round(aloneWal.bytes / (alone.purged * perRun)),
        full_page_image_mb: Math.round(aloneWal.fpiBytes / 1e6),
        postgres_checkpoints: aloneWal.checkpoints,
      },
      with_writers: {
        runs_purged: busy.purged,
        seconds: Number(busy.seconds.toFixed(1)),
        batch_ms_p50: Math.round(percentile(busyBatches, 50)),
        batch_ms_p99: Math.round(percentile(busyBatches, 99)),
        wal_mb: Math.round(busyWal.bytes / 1e6),
        full_page_image_mb: Math.round(busyWal.fpiBytes / 1e6),
        postgres_checkpoints: busyWal.checkpoints,
      },
      writers_alone_wal_mb_per_second: Number((idleWal.bytes / 1e6 / idleSeconds).toFixed(2)),
      dead_tuples: Object.fromEntries(stats.map((r) => [r.relname, Number(r.n_dead_tup)])),
      autovacuums: Object.fromEntries(stats.map((r) => [r.relname, Number(r.autovacuum_count)])),
      vacuum_steps_seconds: Number(vacuumSeconds.toFixed(1)),
      write_ms_idle_p50: ms(percentile(idleLat, 50)),
      write_ms_idle_p99: ms(percentile(idleLat, 99)),
      write_ms_purge_p50: ms(percentile(busyLat, 50)),
      write_ms_purge_p99: ms(percentile(busyLat, 99)),
      write_ms_purge_max: ms(busyLat.length === 0 ? null : busyLat[busyLat.length - 1]),
    };
  } finally {
    await db?.destroy().catch(() => {});
    await admin?.end().catch(() => {});
    removeContainer(id);
  }
}

const commit = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
})();
const meta = {
  commit,
  date: new Date().toISOString(),
  args: argv,
  host: { cpus: cpus().length, memory_gb: Math.round(totalmem() / 2 ** 30) },
};
const results = [];
// Written after every size, so a later failure keeps the earlier numbers.
const save = () => {
  if (opt.out) writeFileSync(opt.out, JSON.stringify({ ...meta, results }, null, 2));
};
for (const size of sizes) {
  console.error(`bench:retention: ${String(size)} steps ...`);
  const r = await arm(size);
  console.error(JSON.stringify(r));
  results.push(r);
  save();
}
const header =
  '| steps seeded | runs purged | purge s | steps/s | batch p50/p99 ms | WAL B/step alone | FPI MB alone | dead steps | VACUUM s | write p99 idle/purge ms |';
const rows = results.map(
  (r) =>
    `| ${String(r.steps_seeded)} | ${String(r.runs_purged)} | ${String(r.purge_seconds)} | ${String(r.steps_per_second)} | ${String(r.batch_ms_p50)}/${String(r.batch_ms_p99)} | ${String(r.alone.wal_bytes_per_step)} | ${String(r.alone.full_page_image_mb)} | ${String(r.dead_tuples.steps)} | ${String(r.vacuum_steps_seconds)} | ${String(r.write_ms_idle_p99)}/${String(r.write_ms_purge_p99)} |`,
);
console.log([header, `|${'---|'.repeat(10)}`, ...rows].join('\n'));
