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
      from: '2020-01-01T00:00:00.000Z',
      to: '2020-01-31T00:00:00.000Z',
      bucket: 'day',
      series: [],
    });
    expect(s.runs.total).toBe(0);
  });

  it.each([
    ['from not before to', '?from=2026-11-02T00:00:00Z&to=2026-11-02T00:00:00Z'],
    ['a window over 31 days', '?from=2026-01-01T00:00:00Z&to=2026-02-02T00:00:00Z'],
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
