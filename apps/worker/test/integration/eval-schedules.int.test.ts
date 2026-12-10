import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createEvalWorkRepository,
  createPool,
  type EvalWorkRepository,
  type FireOptions,
} from '@relay/db';
import { loadCatalog, nextFireAfter, type AiProvider } from '@relay/engine';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createEvalRunner } from '../../src/services/eval-runner.js';

// REQ-500 part two (D-1676): workers fire due eval schedules with SKIP LOCKED and no leader. Each
// fire is one transaction that queues a run of the suite's newest version and moves next_fire_at
// on; eval_runs_schedule_occurrence makes a second run for one occurrence impossible. Runs as the
// relay_worker role from two pools, so the grants and the two-worker case are both real.

const WS = 'ws_default';
const suffix = randomBytes(4).toString('hex');
const LOGIN_A = `relay_worker_sa_${suffix}`;
const LOGIN_B = `relay_worker_sb_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const log = pino({ level: 'silent' });
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  required: ['category'],
};
const CASES = [
  { id: 'c0', input: { subject: 'refund' }, expected: { category: 'billing' } },
  { id: 'c1', input: { subject: 'crash' }, expected: { category: 'bug' } },
];
const OPTIONS: FireOptions = { max: 10, activeLimit: 3, nextAfter: nextFireAfter };

/** The fires of one call; a fire that threw fails the test. */
async function fire(repo: EvalWorkRepository, options: FireOptions = OPTIONS) {
  const { fired, failed } = await repo.fireDue(options);
  expect(failed).toEqual([]);
  return fired;
}

let db: TestDatabase;
let pools: pg.Pool[];
let workerA: EvalWorkRepository;
let workerB: EvalWorkRepository;

function urlAs(login: string): string {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

function workerPool(login: string): pg.Pool {
  return createPool(
    {
      connectionString: urlAs(login),
      max: 4,
      applicationName: 'relay-worker:eval-schedules',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
}

async function addSuite(name: string, version: number, cases = CASES): Promise<void> {
  await db.pool.query(
    `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, model, cases)
     VALUES ($1, $2, $3, 'Classify: {{trigger.body.subject}}', $4, NULL, $5)`,
    [WS, name, version, JSON.stringify(SCHEMA), JSON.stringify(cases)],
  );
}

/** A schedule due `agoSeconds` ago (negative: not due yet). */
async function schedule(
  name: string,
  opts: { cron?: string; agoSeconds?: number; paused?: boolean } = {},
): Promise<Date> {
  const res = await db.pool.query<{ next_fire_at: Date }>(
    `INSERT INTO eval_schedules (workspace_id, suite_name, cron, timezone, next_fire_at, paused_at)
     VALUES ($1, $2, $3, 'UTC', date_trunc('second', now()) - make_interval(secs => $4),
             CASE WHEN $5 THEN now() END)
     RETURNING next_fire_at`,
    [WS, name, opts.cron ?? '0 * * * *', opts.agoSeconds ?? 60, opts.paused === true],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error('schedule insert returned nothing');
  return row.next_fire_at;
}

async function queueRun(suite: string, state = 'queued', scheduledFor: Date | null = null) {
  const id = `evr_${randomUUID()}`;
  await db.pool.query(
    `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total, state,
                            scheduled_for, started_at, finished_at)
     VALUES ($1, $2, $3, 1, 2, $4, $5,
             CASE WHEN $4 <> 'queued' THEN now() END,
             CASE WHEN $4 IN ('succeeded', 'failed', 'cancelled') THEN now() END)`,
    [id, WS, suite, state, scheduledFor],
  );
  return id;
}

async function runsOf(suite: string) {
  const res = await db.pool.query<{
    id: string;
    suite_version: number;
    scheduled_for: Date | null;
    created_by: string | null;
    state: string;
  }>(
    `SELECT id, suite_version, scheduled_for, created_by, state FROM eval_runs
      WHERE suite_name = $1 ORDER BY created_at`,
    [suite],
  );
  return res.rows;
}

async function scheduleRow(suite: string) {
  const res = await db.pool.query<{
    next_fire_at: Date | null;
    last_fired_at: Date | null;
    last_run_id: string | null;
  }>('SELECT next_fire_at, last_fired_at, last_run_id FROM eval_schedules WHERE suite_name = $1', [
    suite,
  ]);
  return res.rows[0];
}

beforeAll(async () => {
  db = await createTestDatabase();
  for (const login of [LOGIN_A, LOGIN_B]) {
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`);
  }
  pools = [workerPool(LOGIN_A), workerPool(LOGIN_B)];
  const [a, b] = pools.map((p) => createEvalWorkRepository(createDb(p), '*'));
  if (a === undefined || b === undefined) throw new Error('two worker pools expected');
  workerA = a;
  workerB = b;
  await addSuite('triage', 1);
  await addSuite('triage', 2, [
    ...CASES,
    { id: 'c2', input: { subject: 'refund again' }, expected: { category: 'billing' } },
  ]);
  for (const name of ['other1', 'other2', 'other3']) await addSuite(name, 1);
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM eval_runs');
  await db.pool.query('DELETE FROM eval_schedules');
});

describe('eval schedules on the worker', () => {
  it('REQ-500: a due schedule fires an eval run exactly once across two workers', async () => {
    const due = await schedule('triage');
    // Both workers poll at once, several times over: one run, one fire.
    const rounds = await Promise.all(
      Array.from({ length: 6 }, (_, i) => fire(i % 2 === 0 ? workerA : workerB)),
    );
    const fires = rounds.flat();
    expect(fires.map((f) => f.outcome)).toEqual(['queued']);
    const runs = await runsOf('triage');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ suite_version: 2, scheduled_for: due, created_by: null });
    const row = await scheduleRow('triage');
    expect(row?.last_run_id).toBe(runs[0]?.id);
    expect(row?.next_fire_at?.getTime()).toBeGreaterThan(Date.now());
    expect(row?.last_fired_at).not.toBeNull();
  });

  it('REQ-500: a worker finding the schedule held by another skips it at once, never waits, and it fires once', async () => {
    await schedule('triage');
    // A third connection holds the row as another worker's fire would.
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT 1 FROM eval_schedules WHERE suite_name = 'triage' FOR UPDATE");
      const started = Date.now();
      const [a, b] = await Promise.all([fire(workerA), fire(workerB)]);
      expect(a).toEqual([]);
      expect(b).toEqual([]);
      // Well under the 5 s statement timeout: SKIP LOCKED, not a wait.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(await runsOf('triage')).toHaveLength(0);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const after = await Promise.all([fire(workerA), fire(workerB)]);
    expect(after.flat().map((f) => f.outcome)).toEqual(['queued']);
    expect(await runsOf('triage')).toHaveLength(1);
  });

  it('REQ-500: a missed stretch fires once and moves on to the next occurrence after now', async () => {
    // Three days of missed hourly occurrences.
    await schedule('triage', { agoSeconds: 3 * 24 * 3600 });
    const fires = await fire(workerA);
    expect(fires.map((f) => f.outcome)).toEqual(['queued']);
    const next = (await scheduleRow('triage'))?.next_fire_at;
    expect(next?.getTime()).toBeGreaterThan(Date.now());
    expect(next?.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(await fire(workerB)).toEqual([]);
    expect(await runsOf('triage')).toHaveLength(1);
  });

  it('REQ-500: an occurrence is skipped while a run of the suite is still queued or running', async () => {
    const manual = await queueRun('triage', 'running');
    await schedule('triage');
    const [one] = await fire(workerA);
    expect(one).toMatchObject({ outcome: 'overlap', runId: null });
    expect((await runsOf('triage')).map((r) => r.id)).toEqual([manual]);
    const row = await scheduleRow('triage');
    // A skipped occurrence records nothing about a fire.
    expect(row?.last_run_id).toBeNull();
    expect(row?.last_fired_at).toBeNull();
    expect(row?.next_fire_at?.getTime()).toBeGreaterThan(Date.now());
  });

  it('REQ-500: an occurrence is skipped when the workspace is at its active-run limit', async () => {
    for (const name of ['other1', 'other2', 'other3']) await queueRun(name);
    await schedule('triage');
    const [one] = await fire(workerA);
    expect(one?.outcome).toBe('limit');
    expect(await runsOf('triage')).toHaveLength(0);
  });

  it('REQ-500: a paused schedule or one not due yet does not fire', async () => {
    await schedule('triage', { paused: true });
    await schedule('other1', { agoSeconds: -600 });
    expect(await fire(workerA)).toEqual([]);
    expect(await runsOf('triage')).toHaveLength(0);
    expect(await runsOf('other1')).toHaveLength(0);
  });

  it('REQ-730: an archived workspace fires no eval schedule; a restore fires the due one once', async () => {
    await schedule('triage');
    // Set directly: the org routes never archive ws_default, but the claim must not care which.
    await db.pool.query('UPDATE workspaces SET archived_at = now() WHERE id = $1', [WS]);
    try {
      expect(await fire(workerA)).toEqual([]);
      expect(await runsOf('triage')).toHaveLength(0);
    } finally {
      await db.pool.query('UPDATE workspaces SET archived_at = NULL WHERE id = $1', [WS]);
    }
    expect(await fire(workerA)).toHaveLength(1);
    expect(await runsOf('triage')).toHaveLength(1);
  });

  it('REQ-500: a run already recorded for the occurrence is never queued twice', async () => {
    const due = await schedule('triage');
    // A finished run for the same occurrence: no overlap, so only the unique index stops it.
    await queueRun('triage', 'succeeded', due);
    const [one] = await fire(workerA);
    expect(one?.outcome).toBe('duplicate');
    expect(await runsOf('triage')).toHaveLength(1);
    expect((await scheduleRow('triage'))?.next_fire_at?.getTime()).toBeGreaterThan(Date.now());
  });

  it('REQ-500: a schedule whose suite is gone skips, and a cron that no longer parses stops', async () => {
    await schedule('missing');
    await schedule('triage', { cron: 'not a cron' });
    const fires = await fire(workerA);
    expect(Object.fromEntries(fires.map((f) => [f.suiteName, f.outcome]))).toEqual({
      missing: 'no_suite',
      triage: 'bad_cron',
    });
    // The cron's own error travels with the outcome, so the log says why it stopped.
    expect(fires.find((f) => f.outcome === 'bad_cron')?.cronError).toBeInstanceOf(Error);
    expect(fires.find((f) => f.outcome === 'no_suite')?.cronError).toBeNull();
    expect((await scheduleRow('triage'))?.next_fire_at).toBeNull();
    expect((await scheduleRow('missing'))?.next_fire_at).not.toBeNull();
    expect(await runsOf('triage')).toHaveLength(0);
  });

  it('REQ-500: a fire that dies before commit leaves no run, does not hold up the others, and fires once later', async () => {
    const due = await schedule('triage', { cron: '5 * * * *', agoSeconds: 120 });
    await schedule('other1');
    // A next_fire_at before Postgres' earliest timestamp fails the UPDATE after the INSERT, as a
    // crash before commit would: that whole fire rolls back.
    const dying: FireOptions = {
      ...OPTIONS,
      nextAfter: (cron, tz, after) =>
        cron === '5 * * * *' ? new Date(-8.64e15) : nextFireAfter(cron, tz, after),
    };
    const first = await workerA.fireDue(dying);
    expect(first.failed.map((f) => f.suiteName)).toEqual(['triage']);
    expect(first.fired.map((f) => [f.suiteName, f.outcome])).toEqual([['other1', 'queued']]);
    expect(await runsOf('triage')).toHaveLength(0);
    expect((await scheduleRow('triage'))?.next_fire_at).toEqual(due);
    expect((await fire(workerB)).map((f) => [f.suiteName, f.outcome])).toEqual([
      ['triage', 'queued'],
    ]);
    expect(await runsOf('triage')).toHaveLength(1);
  });

  it('REQ-500: max caps the schedules one call fires', async () => {
    await schedule('triage');
    await schedule('other1');
    await schedule('other2');
    expect(await fire(workerA, { ...OPTIONS, max: 2 })).toHaveLength(2);
    expect(await fire(workerA, { ...OPTIONS, max: 2 })).toHaveLength(1);
  });

  it('REQ-500: the runner fires the schedule and a pass works the run it queued', async () => {
    await schedule('triage');
    const provider: AiProvider = {
      complete: (req) =>
        Promise.resolve({
          text: JSON.stringify({
            category: (req.messages.at(-1)?.content ?? '').includes('crash') ? 'bug' : 'billing',
          }),
          model: 'alpha-small',
          usage: { prompt: 10, completion: 2 },
          finishReason: 'stop',
        }),
    };
    const runner = createEvalRunner({
      repo: workerA,
      provider,
      ai: { model: 'alpha-small', maxTokens: 256, timeoutMs: 5_000, allowed: null },
      spec: catalog.node('ai'),
      owner: 'worker-a',
      leaseSeconds: 30,
      heartbeatMs: 10_000,
      shutdown: new AbortController().signal,
      log,
      schedules: OPTIONS,
    });
    expect(await runner.fireSchedules()).toBe(1);
    expect(await runner.pass()).toBe(1);
    const [run] = await runsOf('triage');
    expect(run?.state).toBe('succeeded');
    const results = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM eval_results WHERE run_id = $1',
      [run?.id],
    );
    expect(results.rows[0]?.n).toBe(3);
  });
});
