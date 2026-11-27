import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, MAX_PAGE_SIZE, RunList, TriggerResponse } from '@relay/contract';
import { RUN_PAGE_MAX } from '@relay/db';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

let h: ApiHarness;
const created: string[] = [];
beforeAll(async () => {
  h = await startApi();
  await h.seed();
  // Five manual runs of wf_runaway, then two webhook runs of the expense seed, in that order.
  for (let i = 0; i < 5; i += 1) {
    const res = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_runaway/trigger',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: '{"input":{}}',
    });
    created.push(TriggerResponse.parse(JSON.parse(res.body)).run_id);
  }
  for (let i = 0; i < 2; i += 1) {
    const res = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_expense_approval',
      headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
      payload: JSON.stringify({ employee_email: 'a@example.com', amount_usd: 5, description: 'x' }),
    });
    created.push(TriggerResponse.parse(JSON.parse(res.body)).run_id);
  }
});
afterAll(async () => {
  await h.close();
});

const list = (query = '') => h.app.inject({ method: 'GET', url: `/runs${query}`, headers: AUTH });
const page = async (query = ''): Promise<RunList> => {
  const res = await list(query);
  expect(res.statusCode, res.body).toBe(200);
  return RunList.parse(JSON.parse(res.body));
};
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

describe('run list', () => {
  it('REQ-030, REQ-044: newest first, summary rows only, nothing to redact', async () => {
    const res = await list();
    const body = RunList.parse(JSON.parse(res.body));
    expect(body.runs.map((r) => r.run_id)).toEqual([...created].reverse());
    expect(body.next_cursor).toBeNull();
    expect(body.runs[0]).toMatchObject({
      workflow_id: 'wf_expense_approval',
      status: 'queued',
      trigger_type: 'webhook',
      error: null,
      started_at: null,
      finished_at: null,
    });
    expect(body.runs[0]?.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // No snapshot, no input: the list can't leak a secret or a payload.
    expect(res.body).not.toContain('whsec_');
    expect(res.body).not.toContain('a@example.com');
  });

  it('REQ-077: keyset pages with next_cursor cover every run once, in order', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = cursor === null ? '?limit=3' : `?limit=3&cursor=${cursor}`;
      const p = await page(q);
      expect(p.runs.length).toBeLessThanOrEqual(3);
      seen.push(...p.runs.map((r) => r.run_id));
      cursor = p.next_cursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(seen).toEqual([...created].reverse());
    expect(pages).toBe(3);
  });

  it('REQ-030: workflowId filters, and an unknown one is an empty page', async () => {
    const runaway = await page('?workflowId=wf_runaway');
    expect(runaway.runs.map((r) => r.run_id)).toEqual(created.slice(0, 5).reverse());
    expect(runaway.runs.every((r) => r.trigger_type === 'manual')).toBe(true);
    expect(await page('?workflowId=wf_nope')).toEqual({ runs: [], next_cursor: null });
  });

  it.each([
    ['garbage', '?cursor=***'],
    ['not base64 JSON', `?cursor=${Buffer.from('hello').toString('base64url')}`],
    [
      'a pair with a forged id',
      `?cursor=${Buffer.from('["2026-11-27T10:00:00.000000Z","x\' or 1=1"]').toString('base64url')}`,
    ],
    [
      'a pair with a bad time',
      `?cursor=${Buffer.from('["2026-02-30T10:00:00.000000Z","run_a"]').toString('base64url')}`,
    ],
    [
      'a pair with millisecond time',
      `?cursor=${Buffer.from('["2026-11-27T10:00:00.000Z","run_a"]').toString('base64url')}`,
    ],
    [
      'an overlong but well-formed cursor',
      // Padding keeps the pair valid, so only the length guard can refuse it.
      `?cursor=${Buffer.from(`[${' '.repeat(600)}"2026-11-27T10:00:00.000000Z","run_a"]`).toString('base64url')}`,
    ],
    ['limit 0', '?limit=0'],
    ['limit over 200', '?limit=201'],
    ['limit not a number', '?limit=ten'],
    ['an unknown parameter', '?status=queued'],
  ])('REQ-077: %s is a 400 invalid_request', async (_label, query) => {
    const res = await list(query);
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
    // A refused cursor is never echoed back.
    const cursor = new URLSearchParams(query.slice(1)).get('cursor');
    if (cursor !== null) expect(res.body).not.toContain(cursor);
  });

  it('REQ-077: limit 200 is accepted, and a page that ends on the last run has no next_cursor', async () => {
    const max = await page(`?limit=${String(MAX_PAGE_SIZE)}`);
    expect(max.runs).toHaveLength(created.length);
    const exact = await page(`?limit=${String(created.length)}`);
    expect(exact.runs).toHaveLength(created.length);
    expect(exact.next_cursor).toBeNull();
    // The contract's cap and the repository's must agree, or a valid limit would be a 500.
    expect(MAX_PAGE_SIZE).toBe(RUN_PAGE_MAX);
  });

  it('REQ-077: a well-formed cursor before every run is an empty last page, not an error', async () => {
    const before = Buffer.from(JSON.stringify(['2000-01-01T00:00:00.000000Z', 'run_0'])).toString(
      'base64url',
    );
    expect(await page(`?limit=1&cursor=${before}`)).toEqual({ runs: [], next_cursor: null });
  });

  it('REQ-025: the list needs the token', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/runs' });
    expect(res.statusCode).toBe(401);
  });
});
