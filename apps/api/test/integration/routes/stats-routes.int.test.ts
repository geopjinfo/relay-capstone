import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Stats } from '@relay/contract';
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
    const s = Stats.parse(JSON.parse(res.body));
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
    const s = Stats.parse(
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
    expect(Stats.parse(JSON.parse(res.body))).toMatchObject({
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
    const s = Stats.parse(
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
