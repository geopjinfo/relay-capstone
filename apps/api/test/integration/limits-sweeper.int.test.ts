import { randomBytes } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type Database,
} from '@relay/db';
import { wireLimitsSweeper } from '../../src/wiring.js';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';
import { worker } from '../support/pause.js';

// The sweeper runs as the api's own role, so row-level security and the grants are what's
// tested: an unscoped transaction would see no runs at all.
const API_LOGIN = `relay_api_limits_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');
let h: ApiHarness;
let apiPool: pg.Pool;
let apiDb: Kysely<Database>;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
  await h.tdb.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(h.tdb.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  apiDb = createDb(apiPool);
});
afterAll(async () => {
  await apiPool.end();
  await h.tdb.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await h.close();
});

const w = () => worker(h.db);
const log = pino({ level: 'silent' });

function sweeper(queueTtlSeconds = 3_600) {
  return wireLimitsSweeper({
    db: apiDb,
    logger: log,
    metrics: h.metrics,
    limits: { queueTtlSeconds, sweepMs: 60_000 },
  });
}

async function queuedRun(): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows/wf_slow_fulfillment/trigger',
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** Sets the run's snapshot timeout and moves its clock back by `agoSeconds`. */
async function age(runId: string, agoSeconds: number, timeoutSeconds?: number): Promise<void> {
  await sql`
    UPDATE runs SET
      created_at = created_at - make_interval(secs => ${agoSeconds}),
      started_at = started_at - make_interval(secs => ${agoSeconds}),
      definition_snapshot = CASE WHEN ${timeoutSeconds ?? null}::bigint IS NULL
        THEN definition_snapshot #- '{limits,timeout_seconds}'
        ELSE jsonb_set(definition_snapshot, '{limits,timeout_seconds}', to_jsonb(${timeoutSeconds ?? null}::bigint))
      END
    WHERE id = ${runId}`.execute(h.db);
}

const runRow = (runId: string) =>
  h.db
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.run_id', 'runs.id')
    .select([
      'runs.status',
      'runs.error',
      'runs.cancel_reason',
      'runs.cancel_requested_at',
      'jobs.state',
    ])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow();

const auditOf = (runId: string) =>
  h.db
    .selectFrom('audit_events')
    .select(['actor_type', 'actor_id', 'channel', 'action', 'summary'])
    .where('target_id', '=', runId)
    .where('area', '=', 'runs')
    .execute();

describe('limits sweeper (REQ-234)', () => {
  it('REQ-234: a run waiting on an approval past its timeout ends run_timeout and its approval closes', async () => {
    const runId = await queuedRun();
    await w().pause(await w().claim(runId), 'apr_limit_1');
    await age(runId, 120, 60);
    expect(await sweeper().sweep()).toBeGreaterThanOrEqual(1);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'cancelled', state: 'done', cancel_reason: 'run_timeout' });
    expect(run.error).toMatchObject({ code: 'run_timeout' });
    const steps = await h.db
      .selectFrom('steps')
      .select(['status', 'error'])
      .where('run_id', '=', runId)
      .execute();
    for (const s of steps.filter((x) => x.status === 'cancelled'))
      expect(s.error).toMatchObject({ code: 'run_timeout' });
    const approval = await h.db
      .selectFrom('approvals')
      .select('status')
      .where('id', '=', 'apr_limit_1')
      .executeTakeFirstOrThrow();
    expect(approval.status).toBe('closed');
    const audit = (await auditOf(runId)).filter((a) => a.action === 'cancelled');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'system', actor_id: null, channel: 'system' });
    expect(audit[0]?.summary).toMatchObject({ reason: 'run_timeout' });
  });

  it('REQ-234: a parked run in a delay past its timeout ends run_timeout', async () => {
    const runId = await queuedRun();
    await w().delay(await w().claim(runId), 600_000);
    await age(runId, 120, 60);
    await sweeper().sweep();
    expect(await runRow(runId)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'run_timeout',
    });
  });

  it('REQ-234: a leased run past its timeout is only flagged; its worker ends it', async () => {
    const runId = await queuedRun();
    await w().claim(runId);
    await age(runId, 120, 60);
    await sweeper().sweep();
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'running', state: 'leased', cancel_reason: 'run_timeout' });
    expect(run.cancel_requested_at).not.toBeNull();
    // Flagged runs are not picked again.
    const uow = createUnitOfWork(h.db, (ex) => createRepositories(ex, DEFAULT_SCOPE));
    const due = await uow.transaction(async ({ runs }) => ({
      ok: true,
      due: await runs.overLimits({ queueTtlSeconds: 3_600, limit: 100 }),
    }));
    expect(due.due.map((d) => d.runId)).not.toContain(runId);
  });

  it('REQ-234: a run inside its timeout, or with none, is left alone', async () => {
    const inside = await queuedRun();
    await w().delay(await w().claim(inside), 600_000);
    await age(inside, 30, 60);
    const none = await queuedRun();
    await w().delay(await w().claim(none), 600_000);
    await age(none, 100_000);
    await sweeper().sweep();
    expect(await runRow(inside)).toMatchObject({ status: 'running', cancel_reason: null });
    expect(await runRow(none)).toMatchObject({ status: 'running', cancel_reason: null });
  });

  it('REQ-234: a queued run never started past the queue TTL ends queue_ttl_expired; 0 turns it off', async () => {
    const off = await queuedRun();
    await age(off, 7_200);
    await sweeper(0).sweep();
    expect(await runRow(off)).toMatchObject({ status: 'queued', cancel_reason: null });

    const fresh = await queuedRun();
    await sweeper().sweep();
    expect(await runRow(fresh)).toMatchObject({ status: 'queued', cancel_reason: null });

    await sweeper().sweep();
    const run = await runRow(off);
    expect(run).toMatchObject({
      status: 'cancelled',
      state: 'done',
      cancel_reason: 'queue_ttl_expired',
    });
    expect(run.error).toMatchObject({ code: 'queue_ttl_expired' });
  });

  it('REQ-234: a person cancel after a limit flag ends the run with the first reason', async () => {
    const runId = await queuedRun();
    await w().delay(await w().claim(runId), 600_000);
    // A limit flag that landed while a worker held the run, before it parked in the delay.
    const uow = createUnitOfWork(h.db, (ex) => createRepositories(ex, DEFAULT_SCOPE));
    await uow.transaction(async ({ runs }) => ({
      ok: true,
      o: await runs.requestCancel(runId, 'run_timeout'),
    }));
    const res = await h.app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'cancelled', cancel_reason: 'run_timeout' });
    expect(run.error).toMatchObject({ code: 'run_timeout' });
  });

  it('REQ-234: a timeout too large for a timestamp is never reached and breaks no sweep', async () => {
    const huge = await queuedRun();
    await w().delay(await w().claim(huge), 600_000);
    await age(huge, 120, 9_007_199_254_740_991);
    const due = await queuedRun();
    await w().delay(await w().claim(due), 600_000);
    await age(due, 120, 60);
    await sweeper().sweep();
    expect(await runRow(huge)).toMatchObject({ status: 'running', cancel_reason: null });
    expect(await runRow(due)).toMatchObject({ status: 'cancelled', cancel_reason: 'run_timeout' });
  });

  it('REQ-234: a person cancel keeps code cancelled and no reason', async () => {
    const runId = await queuedRun();
    const res = await h.app.inject({
      method: 'POST',
      url: `/runs/${runId}/cancel`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'cancelled', cancel_reason: null });
    expect(run.error).toMatchObject({ code: 'cancelled' });
  });
});
