import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, GradedStats, WorkflowStats } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
  for (let i = 0; i < 3; i += 1)
    await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_runaway/trigger',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: '{"input":{}}',
    });
});
afterAll(async () => {
  await h.close();
});

const get = (query = '') => h.app.inject({ method: 'GET', url: `/stats${query}`, headers: AUTH });
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

describe('stats route', () => {
  it('REQ-226: by default the last 24 hours, hourly, with the runs just triggered', async () => {
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    const s = GradedStats.parse(JSON.parse(res.body));
    expect(Date.parse(s.to) - Date.parse(s.from)).toBe(24 * 3_600_000);
    expect(s.bucket).toBe('hour');
    expect(s.runs.total).toBe(3);
    expect(s.runs.by_status.queued).toBe(3);
    expect(s.runs.by_trigger).toEqual({ manual: 3, webhook: 0 });
    expect(s.success_rate).toBeNull();
    expect(s.duration_ms).toEqual({ p50: null, p95: null });
    expect(s.series.reduce((n, b) => n + b.by_status.queued, 0)).toBe(3);
  });

  it('REQ-226: an explicit window and daily buckets', async () => {
    const s = GradedStats.parse(
      JSON.parse((await get('?from=2020-01-01T00:00:00Z&to=2020-01-31T00:00:00Z&bucket=day')).body),
    );
    expect(s).toMatchObject({
      from: '2020-01-01T00:00:00Z',
      to: '2020-01-31T00:00:00Z',
      bucket: 'day',
      series: [],
    });
    expect(s.runs.total).toBe(0);
  });

  it('REQ-226: a window of exactly 31 days, and one of 800 microseconds echoed as sent', async () => {
    expect((await get('?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z')).statusCode).toBe(200);
    const res = await get('?from=2026-11-01T00:00:00.000100Z&to=2026-11-01T00:00:00.000900Z');
    expect(res.statusCode, res.body).toBe(200);
    expect(GradedStats.parse(JSON.parse(res.body))).toMatchObject({
      from: '2026-11-01T00:00:00.000100Z',
      to: '2026-11-01T00:00:00.000900Z',
    });
  });

  it('REQ-226: success_rate is succeeded over ended runs', async () => {
    await h.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         created_at, started_at, finished_at)
       SELECT 'run_stats_' || g, w.id, w.definition, s, 'manual', '{}', md5(g::text),
              '2025-06-01T10:00:00Z', '2025-06-01T10:00:00Z', '2025-06-01T10:00:01Z'
       FROM workflows w,
            (VALUES (1, 'succeeded'), (2, 'succeeded'), (3, 'succeeded'), (4, 'failed')) v(g, s)
       WHERE w.id = 'wf_runaway'`,
    );
    const s = GradedStats.parse(
      JSON.parse((await get('?from=2025-06-01T00:00:00Z&to=2025-06-02T00:00:00Z')).body),
    );
    expect(s.runs.total).toBe(4);
    expect(s.success_rate).toBe(0.75);
    expect(s.duration_ms).toEqual({ p50: 1000, p95: 1000 });
  });

  it.each([
    ['from not before to', '?from=2026-11-02T00:00:00Z&to=2026-11-02T00:00:00Z'],
    ['a window over 31 days', '?from=2026-01-01T00:00:00Z&to=2026-02-02T00:00:00Z'],
    ['31 days and a microsecond', '?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00.000001Z'],
    [
      'to before from by a microsecond',
      '?from=2026-11-01T00:00:00.000002Z&to=2026-11-01T00:00:00.000001Z',
    ],
    ['a time without a zone', '?from=2026-11-01T00:00:00'],
    ['an unknown bucket', '?bucket=week'],
    ['an unknown parameter', '?status=failed'],
  ])('REQ-226: %s is a 400 invalid_request', async (_label, query) => {
    const res = await get(query);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-226: the route needs the token', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/stats' })).statusCode).toBe(401);
  });
});

describe('per-workflow stats route', () => {
  let prod: ApiHarness;
  beforeAll(async () => {
    prod = await startApi({ env: { RELAY_PROFILE: 'production' } });
    await prod.seed();
    for (const id of ['wf_runaway', 'wf_runaway', 'wf_slow_fulfillment'])
      await prod.app.inject({
        method: 'POST',
        url: `/workflows/${id}/trigger`,
        headers: { ...AUTH, 'content-type': 'application/json' },
        payload: '{"input":{}}',
      });
  });
  afterAll(async () => {
    await prod.close();
  });
  const getWf = (query = '') =>
    prod.app.inject({ method: 'GET', url: `/stats/workflows${query}`, headers: AUTH });

  it('REQ-250: by default the last 24 hours, one row per workflow that ran, by id', async () => {
    const res = await getWf();
    expect(res.statusCode, res.body).toBe(200);
    const s = WorkflowStats.parse(JSON.parse(res.body));
    expect(Date.parse(s.to) - Date.parse(s.from)).toBe(24 * 3_600_000);
    expect(s.workflows.map((w) => [w.workflow_id, w.runs.total])).toEqual([
      ['wf_runaway', 2],
      ['wf_slow_fulfillment', 1],
    ]);
    expect(s.workflows[0]).toMatchObject({
      runs: { by_status: { queued: 2 } },
      success_rate: null,
      duration_ms: { p50: null, p95: null },
    });
    expect(Date.parse(s.workflows[0]?.last_run_at ?? '')).toBeGreaterThan(Date.parse(s.from));
  });

  it('REQ-250: workflowId narrows to that workflow; success_rate is succeeded over ended runs', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         created_at, started_at, finished_at)
       SELECT 'run_wfstats_' || g, w.id, w.definition, s, 'manual', '{}', md5(g::text),
              '2025-06-01T10:00:00Z', '2025-06-01T10:00:00Z', '2025-06-01T10:00:02Z'
       FROM workflows w, (VALUES (1, 'succeeded'), (2, 'cancelled')) v(g, s)
       WHERE w.id = 'wf_runaway'`,
    );
    const res = await getWf(
      '?from=2025-06-01T00:00:00Z&to=2025-06-02T00:00:00Z&workflowId=wf_runaway',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(WorkflowStats.parse(JSON.parse(res.body))).toEqual({
      from: '2025-06-01T00:00:00Z',
      to: '2025-06-02T00:00:00Z',
      workflows: [
        {
          workflow_id: 'wf_runaway',
          runs: {
            total: 2,
            by_status: {
              queued: 0,
              running: 0,
              waiting_approval: 0,
              succeeded: 1,
              failed: 0,
              cancelled: 1,
            },
          },
          success_rate: 0.5,
          duration_ms: { p50: 2000, p95: 2000 },
          last_run_at: '2025-06-01T10:00:00.000Z',
        },
      ],
    });
    const none = await getWf('?from=2025-06-01T00:00:00Z&to=2025-06-02T00:00:00Z&workflowId=wf_x');
    expect(WorkflowStats.parse(JSON.parse(none.body)).workflows).toEqual([]);
  });

  it.each([
    ['from not before to', '?from=2026-11-02T00:00:00Z&to=2026-11-02T00:00:00Z'],
    ['a window over 31 days', '?from=2026-01-01T00:00:00Z&to=2026-02-02T00:00:00Z'],
    ['an empty workflowId', '?workflowId='],
    ['a bucket, which this route has no use for', '?bucket=hour'],
  ])('REQ-250: %s is a 400 invalid_request', async (_label, query) => {
    const res = await getWf(query);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-250: hourly=true adds runs and failures per hour of the window, oldest first', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         created_at, started_at, finished_at)
       SELECT 'run_hourly_' || g, w.id, w.definition, s, 'manual', '{}', md5('h' || g::text),
              t::timestamptz, t::timestamptz, t::timestamptz + interval '1 second'
       FROM workflows w, (VALUES
         (1, 'succeeded', '2025-07-01T00:10:00Z'),
         (2, 'failed', '2025-07-01T00:59:59Z'),
         (3, 'succeeded', '2025-07-01T02:00:00Z'),
         (4, 'failed', '2025-07-01T02:30:00Z'),
         (5, 'failed', '2025-07-01T03:59:00Z')) v(g, s, t)
       WHERE w.id = 'wf_runaway'`,
    );
    const res = await getWf(
      '?from=2025-07-01T00:00:00Z&to=2025-07-01T04:00:00Z&workflowId=wf_runaway&hourly=true',
    );
    expect(res.statusCode, res.body).toBe(200);
    const [row] = WorkflowStats.parse(JSON.parse(res.body)).workflows;
    // Hour 1 has no run, so it reads 0, and every hour of the window has an entry.
    expect(row?.hourly).toEqual({ total: [2, 0, 2, 1], failed: [1, 0, 1, 1] });
    // A part hour at the end still gets its slot.
    const part = await getWf(
      '?from=2025-07-01T00:00:00Z&to=2025-07-01T02:30:00Z&workflowId=wf_runaway&hourly=true',
    );
    expect(WorkflowStats.parse(JSON.parse(part.body)).workflows[0]?.hourly?.total).toEqual([
      2, 0, 1,
    ]);
    // Without the flag the rows stay as they were.
    const plain = await getWf('?from=2025-07-01T00:00:00Z&to=2025-07-01T04:00:00Z');
    expect(WorkflowStats.parse(JSON.parse(plain.body)).workflows[0]).not.toHaveProperty('hourly');
  });

  it('REQ-250: hourly without a workflowId gives each workflow its own hours, summing to its totals', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         created_at, started_at, finished_at)
       SELECT 'run_hourly2_' || g, w.id, w.definition, s, 'manual', '{}', md5('h2' || g::text),
              t::timestamptz, t::timestamptz, t::timestamptz + interval '1 second'
       FROM workflows w JOIN (VALUES
         (1, 'wf_runaway', 'succeeded', '2025-08-01T00:10:00Z'),
         (2, 'wf_runaway', 'failed', '2025-08-01T01:10:00Z'),
         (3, 'wf_slow_fulfillment', 'failed', '2025-08-01T01:20:00Z'),
         (4, 'wf_slow_fulfillment', 'succeeded', '2025-08-01T01:40:00Z')) v(g, wf, s, t)
         ON w.id = v.wf`,
    );
    const res = await getWf('?from=2025-08-01T00:00:00Z&to=2025-08-01T02:00:00Z&hourly=true');
    expect(res.statusCode, res.body).toBe(200);
    const rows = WorkflowStats.parse(JSON.parse(res.body)).workflows;
    expect(rows.map((w) => [w.workflow_id, w.hourly])).toEqual([
      ['wf_runaway', { total: [1, 1], failed: [0, 1] }],
      ['wf_slow_fulfillment', { total: [0, 2], failed: [0, 1] }],
    ]);
    const sum = (xs: readonly number[] | undefined) => (xs ?? []).reduce((a, b) => a + b, 0);
    for (const w of rows) {
      expect(sum(w.hourly?.total)).toBe(w.runs.total);
      expect(sum(w.hourly?.failed)).toBe(w.runs.by_status.failed);
    }
  });

  it('REQ-250: sub-millisecond bounds still give every started hour its own slot', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         created_at)
       SELECT 'run_hourly3', w.id, w.definition, 'queued', 'manual', '{}', md5('h3'),
              '2025-09-01T01:00:00.000500Z'
       FROM workflows w WHERE w.id = 'wf_runaway'`,
    );
    const res = await getWf(
      '?from=2025-09-01T00:00:00.000001Z&to=2025-09-01T01:00:00.000999Z&workflowId=wf_runaway&hourly=true',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(WorkflowStats.parse(JSON.parse(res.body)).workflows[0]?.hourly).toEqual({
      total: [0, 1],
      failed: [0, 0],
    });
  });

  it('REQ-250: hourly over a window longer than 48 hours, or not "true", is a 400', async () => {
    const long = await getWf('?from=2025-07-01T00:00:00Z&to=2025-07-03T00:00:01Z&hourly=true');
    expect(long.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(long.body)).error.message).toMatch(/48 hours/);
    expect(
      (await getWf('?from=2025-07-01T00:00:00Z&to=2025-07-03T00:00:00Z&hourly=true')).statusCode,
    ).toBe(200);
    expect((await getWf('?hourly=1')).statusCode).toBe(400);
  });

  it('REQ-250: the route needs a credential, and graded has no such route', async () => {
    expect((await prod.app.inject({ method: 'GET', url: '/stats/workflows' })).statusCode).toBe(
      401,
    );
    const graded = await h.app.inject({ method: 'GET', url: '/stats/workflows', headers: AUTH });
    expect(graded.statusCode).toBe(404);
  });
});
