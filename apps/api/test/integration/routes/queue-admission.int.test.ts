import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const MANUAL = 'wf_slow_fulfillment';
const EXPENSE = 'wf_expense_approval';
const EXPENSE_SECRET = 'whsec_expense_774';
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const CAP = 3;

const trigger = (h: ApiHarness, key?: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${MANUAL}/trigger`,
    headers: key === undefined ? JSON_HEADERS : { ...JSON_HEADERS, 'idempotency-key': key },
    payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
  });

const hook = (h: ApiHarness) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': EXPENSE_SECRET },
    payload: JSON.stringify({
      employee_email: 'dev1@example.com',
      amount_usd: 250,
      description: 'Ticket',
    }),
  });

const runIdOf = (body: string): string => TriggerResponse.parse(JSON.parse(body)).run_id;
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

async function runCount(h: ApiHarness): Promise<number> {
  const row = await h.db
    .selectFrom('runs')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** Every job taken, as if workers had drained the queue. */
async function drain(h: ApiHarness): Promise<void> {
  await sql`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`.execute(
    h.db,
  );
}

/** Adds `n` due jobs with manual triggers; the cap by default. */
async function fill(h: ApiHarness, n = CAP): Promise<void> {
  for (let i = 0; i < n; i += 1) expect((await trigger(h)).statusCode).toBe(202);
}

async function fullCount(h: ApiHarness, triggerType: string): Promise<number | undefined> {
  const metric = h.metrics.registry.getSingleMetric('relay_queue_full_total');
  if (metric === undefined) return undefined;
  return (await metric.get()).values.find((v) => v.labels['trigger_type'] === triggerType)?.value;
}

describe('queue admission (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_RATE_LIMITS: 'false',
        RELAY_MAX_READY_JOBS: String(CAP),
      },
    });
    await h.seed();
  });
  beforeEach(async () => {
    await drain(h);
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-261: a trigger with the cap of due jobs waiting is 503 queue_full with Retry-After, and no run', async () => {
    await fill(h);
    const before = await runCount(h);
    const res = await trigger(h);
    expect(res.statusCode).toBe(503);
    expect(errorOf(res.body)).toEqual({
      code: 'queue_full',
      message: `${String(CAP)} or more runs are already waiting for a worker; retry later`,
    });
    expect(res.headers['retry-after']).toBe('30');
    expect(await runCount(h)).toBe(before);
    expect(await fullCount(h, 'manual')).toBeGreaterThanOrEqual(1);
    // Once workers take the backlog, the same request is admitted.
    await drain(h);
    expect((await trigger(h)).statusCode).toBe(202);
  });

  it('REQ-261: a webhook is refused the same way', async () => {
    await fill(h);
    const res = await hook(h);
    expect(res.statusCode).toBe(503);
    expect(errorOf(res.body).code).toBe('queue_full');
    expect(res.headers['retry-after']).toBe('30');
    expect(await fullCount(h, 'webhook')).toBeGreaterThanOrEqual(1);
  });

  it('REQ-261: a re-run is refused the same way', async () => {
    const first = await trigger(h);
    const source = runIdOf(first.body);
    await sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = ${source}`.execute(
      h.db,
    );
    await drain(h);
    await fill(h);
    const res = await h.app.inject({
      method: 'POST',
      url: `/runs/${source}/rerun`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ confirm: true }),
    });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res.body).code).toBe('queue_full');
  });

  it('REQ-261: jobs not due yet, leased or parked are not backlog', async () => {
    await fill(h);
    // One each: not due, leased by a worker, parked on an approval.
    await sql`
      UPDATE jobs SET
        state = (CASE n WHEN 1 THEN 'ready' WHEN 2 THEN 'leased' ELSE 'parked' END),
        run_at = CASE n WHEN 1 THEN now() + interval '1 hour' ELSE run_at END,
        lease_owner = CASE n WHEN 2 THEN 'w-test' END,
        lease_expires_at = CASE n WHEN 2 THEN now() + interval '1 minute' END
      FROM (SELECT run_id, row_number() OVER (ORDER BY run_id) AS n
              FROM jobs WHERE state = 'ready') AS picked
      WHERE jobs.run_id = picked.run_id`.execute(h.db);
    expect((await trigger(h)).statusCode).toBe(202);
  });

  it('REQ-261: an Idempotency-Key replay is answered at the cap with the run it started', async () => {
    const first = await trigger(h, 'admission-key-1');
    expect(first.statusCode).toBe(202);
    await fill(h, CAP - 1);
    const replay = await trigger(h, 'admission-key-1');
    expect(replay.statusCode).toBe(202);
    expect(runIdOf(replay.body)).toBe(runIdOf(first.body));
    // A new key at the cap is a new run, so it is refused, and the refusal frees the key.
    expect((await trigger(h, 'admission-key-2')).statusCode).toBe(503);
    await drain(h);
    const retried = await trigger(h, 'admission-key-2');
    expect(retried.statusCode).toBe(202);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
  });

  it('REQ-261: the document declares the 503 on the manual trigger and /hooks', async () => {
    const doc = await h.app.inject({ method: 'GET', url: '/docs/json', headers: AUTH });
    expect(JSON.parse(doc.body)).toMatchObject({
      paths: {
        '/workflows/{workflowId}/trigger': { post: { responses: { '503': {} } } },
        '/hooks/{workflowId}': { post: { responses: { '503': {} } } },
      },
    });
  });
});

describe('queue admission (graded)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_MAX_READY_JOBS: String(CAP) } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-261: graded never refuses a trigger for the backlog, as in v1', async () => {
    for (let i = 0; i < CAP * 3; i += 1) expect((await trigger(h)).statusCode).toBe(202);
    expect((await hook(h)).statusCode).toBe(202);
    expect(h.metrics.registry.getSingleMetric('relay_queue_full_total')).toBeUndefined();
    const doc = await h.app.inject({ method: 'GET', url: '/docs/json', headers: AUTH });
    expect(JSON.parse(doc.body)).not.toMatchObject({
      paths: { '/workflows/{workflowId}/trigger': { post: { responses: { '503': {} } } } },
    });
  });
});
