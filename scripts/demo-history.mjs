// REQ-652: `pnpm demo:history` gives a demo database a month of run history, so the overview,
// runs list and charts look lived in. It copies the database's own finished runs (and their
// steps) back in time, so every copy opens to a real trace. Run real runs first, then this once.
//   DATABASE_URL=... node scripts/demo-history.mjs [--count 500] [--days 30] [--seed 2026]
// Never for graded data: it refuses a database that already holds runs older than two days.
import { parseArgs } from 'node:util';
import { createPool } from '@relay/db';
import { planHistory } from './demo-history-plan.mjs';

const { values: opt } = parseArgs({
  options: {
    count: { type: 'string', default: '500' },
    days: { type: 'string', default: '30' },
    seed: { type: 'string', default: '2026' },
  },
});
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('demo:history: DATABASE_URL is not set');
  process.exit(2);
}
const pool = createPool(
  {
    connectionString: databaseUrl,
    max: 1,
    applicationName: 'relay-demo-history',
    statementTimeoutMs: 30_000,
    idleInTransactionTimeoutMs: 60_000,
  },
  { onIdleClientError: (err) => console.error('demo:history: idle client failed', err.message) },
);
const client = await pool.connect();
try {
  const old = await client.query(
    `SELECT count(*)::int AS n FROM runs WHERE created_at < now() - interval '2 days'`,
  );
  if (old.rows[0].n > 0) {
    console.error('demo:history: this database already has older runs; it only seeds a fresh demo');
    process.exit(3);
  }
  const templates = await client.query(
    `SELECT id, workflow_id, status, started_at,
            greatest(1, (extract(epoch FROM finished_at - started_at) * 1000)::int) AS duration_ms
       FROM runs
      WHERE status IN ('succeeded', 'failed', 'cancelled') AND started_at IS NOT NULL
        AND parent_run_id IS NULL AND rerun_of IS NULL AND recovery_of IS NULL`,
  );
  const startedAt = new Map(templates.rows.map((t) => [t.id, t.started_at.getTime()]));
  const plan = planHistory({
    templates: templates.rows,
    now: Date.now(),
    days: Number(opt.days),
    count: Number(opt.count),
    seed: Number(opt.seed),
  });
  if (plan.length === 0) {
    console.error('demo:history: no finished runs to copy; run a few workflows first');
    process.exit(4);
  }
  const columns = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'steps'
        AND is_identity = 'NO' AND is_generated = 'NEVER'
      ORDER BY ordinal_position`,
  );
  const shifted = new Set(['started_at', 'finished_at', 'resume_at', 'next_attempt_at']);
  // Dispatch evidence is the worker's to record (migration 0044 refuses it on insert); a copy of a
  // finished step needs none.
  const names = columns.rows.map((c) => c.column_name).filter((n) => n !== 'dispatch_state');
  const select = names.map((name) => {
    if (name === 'run_id') return '$2::text';
    if (name === 'idempotency_key')
      return `CASE WHEN idempotency_key IS NULL THEN NULL ELSE $2::text || ':' || step_seq END`;
    if (shifted.has(name)) return `${name} + $3::interval`;
    return name;
  });
  await client.query('BEGIN');
  for (const copy of plan) {
    // The copy keeps the template's definition, input and outcome; only its id and clock move.
    // No trace or event links: those belong to the run it was copied from.
    const fields = {
      id: copy.id,
      created_at: copy.created_at,
      started_at: copy.started_at,
      finished_at: copy.finished_at,
      trace_id: null,
      trace_parent: null,
      event_seq: 0,
    };
    await client.query(
      `INSERT INTO runs
       SELECT (jsonb_populate_record(NULL::runs, to_jsonb(r) || $2::jsonb)).* FROM runs r WHERE r.id = $1`,
      [copy.template, JSON.stringify(fields)],
    );
    await client.query(
      `INSERT INTO steps (${names.join(', ')})
       SELECT ${select.join(', ')} FROM steps
        WHERE run_id = $1`,
      [
        copy.template,
        copy.id,
        `${String(Date.parse(copy.started_at) - (startedAt.get(copy.template) ?? 0))} milliseconds`,
      ],
    );
  }
  await client.query('COMMIT');
  console.log(`demo:history: copied ${String(plan.length)} runs over ${opt.days} days`);
} catch (err) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw err;
} finally {
  client.release();
  await pool.end();
}
