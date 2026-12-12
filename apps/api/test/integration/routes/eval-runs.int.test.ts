import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  EvalRun,
  EvalRunComparison,
  EvalRunDetail,
  EvalRunList,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-283 part two (a), D-1672: eval runs of a suite version queued, read with their summary,
// and cancelled. Results are inserted here as the worker (part two b) will store them.

let prod: ApiHarness;
let noFlag: ApiHarness;
let graded: ApiHarness;
let editor: Record<string, string>;
let viewer: Record<string, string>;

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole) {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `evals-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return {
    userId: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

beforeAll(async () => {
  [prod, noFlag, graded] = await Promise.all([
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_EVAL_SUITES: 'true' },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } }),
    startApi(),
  ]);
  const e = await member(prod, 'editor');
  editor = e.headers;
  viewer = (await member(prod, 'viewer')).headers;
});
afterAll(async () => {
  await Promise.all([prod.close(), noFlag.close(), graded.close()]);
});

const SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: ['billing', 'bug'] },
    urgent: { type: 'boolean' },
  },
};
const CASES = [
  { id: 'refund', input: { s: 'Refund' }, expected: { category: 'billing' } },
  { id: 'crash', input: { s: 'Crash' }, expected: { category: 'bug', urgent: true } },
  { id: 'late', input: { s: 'Late' }, expected: { category: 'billing' } },
  { id: 'odd', input: { s: 'Odd' }, expected: { category: 'bug' } },
];
const suiteBody = (over: Record<string, unknown> = {}) => ({
  expectedVersion: 0,
  prompt: 'Classify {{trigger.body.s}}',
  output_schema: SCHEMA,
  model: 'gpt-6-luna',
  cases: CASES,
  ...over,
});
const post = (url: string, payload: object, headers = editor, h = prod) =>
  h.app.inject({ method: 'POST', url, headers, payload });
const get = (url: string, headers = viewer, h = prod) =>
  h.app.inject({ method: 'GET', url, headers });
const start = async (name: string, payload: object = {}) => {
  const res = await post(`/ai/eval-suites/${name}/runs`, payload);
  expect(res.statusCode, res.body).toBe(202);
  return EvalRun.parse(res.json());
};
const cancel = (id: string, headers = editor) => post(`/ai/eval-runs/${id}/cancel`, {}, headers);

/** Stores a case result the way the worker will (part two b). */
async function result(
  runId: string,
  index: number,
  r: {
    outcome: 'pass' | 'fail' | 'error';
    output?: unknown;
    mismatched?: string[];
    error?: string;
    cost?: number | null;
    latency?: number | null;
  },
) {
  await prod.tdb.pool.query(
    `INSERT INTO eval_results (run_id, workspace_id, case_index, case_id, outcome, output,
       mismatched, error_code, model_returned, prompt_tokens, completion_tokens, cost_micros, latency_ms)
     VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, $7, 'gpt-6-luna-2026-10-01', 10, 5, $8, $9)`,
    [
      runId,
      index,
      CASES[index]?.id,
      r.outcome,
      r.output === undefined ? null : JSON.stringify(r.output),
      r.mismatched ?? [],
      r.error ?? null,
      r.cost === undefined ? 1000 : r.cost,
      r.latency === undefined ? 100 * (index + 1) : r.latency,
    ],
  );
}

beforeAll(async () => {
  for (const name of ['triage', 'other']) {
    const res = await post(`/ai/eval-suites/${name}`, suiteBody());
    expect(res.statusCode, res.body).toBe(201);
  }
  const v2 = await post('/ai/eval-suites/triage', suiteBody({ expectedVersion: 1, model: null }));
  expect(v2.statusCode, v2.body).toBe(201);
});

describe('eval runs (REQ-283)', () => {
  it('REQ-283: starting a run queues the newest version, or the one named, and answers 202', async () => {
    const newest = await start('triage');
    expect(newest).toMatchObject({
      suite: 'triage',
      suite_version: 2,
      model: null,
      state: 'queued',
      cases_total: 4,
      error: null,
      started_at: null,
      finished_at: null,
    });
    expect(newest.id).toMatch(/^evr_[0-9a-f-]{36}$/);
    const named = await start('triage', { version: 1 });
    expect(named).toMatchObject({ suite_version: 1, model: 'gpt-6-luna' });
    await cancel(newest.id);
    await cancel(named.id);
  });

  it('REQ-283: an unknown suite or version is 404, and a viewer can not start a run', async () => {
    expect((await post('/ai/eval-suites/nobody/runs', {})).statusCode).toBe(404);
    expect((await post('/ai/eval-suites/triage/runs', { version: 9 })).statusCode).toBe(404);
    expect((await post('/ai/eval-suites/triage/runs', {}, viewer)).statusCode).toBe(403);
    expect((await post('/ai/eval-suites/triage/runs', { version: 0 })).statusCode).toBe(400);
  });

  it('REQ-283: a workspace has at most 3 runs queued or running; a fourth is 409 eval_run_limit_reached', async () => {
    const runs = [await start('triage'), await start('triage'), await start('other')];
    const fourth = await post('/ai/eval-suites/triage/runs', {});
    expect(fourth.statusCode, fourth.body).toBe(409);
    expect(ErrorBody.parse(fourth.json()).error.code).toBe('eval_run_limit_reached');
    await cancel(runs[0]?.id ?? '');
    const freed = await post('/ai/eval-suites/triage/runs', {});
    expect(freed.statusCode).toBe(202);
    for (const id of [runs[1]?.id, runs[2]?.id, EvalRun.parse(freed.json()).id])
      await cancel(id ?? '');
  });

  it('REQ-283: a run reads back with its summary: pass rate, confusion matrices, tokens, cost and latency', async () => {
    const run = await start('triage');
    await result(run.id, 0, { outcome: 'pass', output: { category: 'billing', urgent: false } });
    await result(run.id, 1, {
      outcome: 'fail',
      output: { category: 'billing', urgent: true },
      mismatched: ['category'],
      cost: null,
    });
    await result(run.id, 2, { outcome: 'error', error: 'ai_output_invalid', latency: 400 });

    const res = await get(`/ai/eval-runs/${run.id}`);
    expect(res.statusCode, res.body).toBe(200);
    const detail = EvalRunDetail.parse(res.json());
    expect(detail.summary).toEqual({
      total: 4,
      done: 3,
      passed: 1,
      failed: 1,
      errored: 1,
      pass_rate: 1 / 3,
      confusion: [
        {
          field: 'category',
          labels: ['"billing"', '"bug"', null],
          // Rows are expected billing, bug, outside; columns answered the same way.
          counts: [
            [1, 0, 1],
            [1, 0, 0],
            [0, 0, 0],
          ],
        },
      ],
      tokens: { prompt: 30, completion: 15 },
      cost_micros: '2000',
      unpriced: 1,
      latency_ms: { p50: 200, p95: 400 },
    });
    expect(detail.results.map((r) => [r.case_id, r.outcome, r.mismatched, r.error_code])).toEqual([
      ['refund', 'pass', [], null],
      ['crash', 'fail', ['category'], null],
      ['late', 'error', [], 'ai_output_invalid'],
    ]);
    expect(detail.results[0]).toMatchObject({
      output: { category: 'billing', urgent: false },
      model: 'gpt-6-luna-2026-10-01',
      cost_micros: '1000',
      latency_ms: 100,
    });
    await cancel(run.id);
  });

  it('REQ-283: five starts at once queue exactly three runs', async () => {
    const all = await Promise.all(
      Array.from({ length: 5 }, () => post('/ai/eval-suites/triage/runs', {})),
    );
    expect(all.map((r) => r.statusCode).sort()).toEqual([202, 202, 202, 409, 409]);
    for (const r of all.filter((x) => x.statusCode === 202))
      await cancel(EvalRun.parse(r.json()).id);
  });

  it('REQ-283: an answer outside the enum, or missing, counts in the outside column like an error', async () => {
    const run = await start('triage');
    await result(run.id, 0, {
      outcome: 'fail',
      output: { category: 'refund' },
      mismatched: ['category'],
    });
    await result(run.id, 1, {
      outcome: 'fail',
      output: { urgent: true },
      mismatched: ['category'],
    });
    const detail = EvalRunDetail.parse((await get(`/ai/eval-runs/${run.id}`)).json());
    expect(detail.summary.confusion).toEqual([
      {
        field: 'category',
        labels: ['"billing"', '"bug"', null],
        counts: [
          [0, 0, 1],
          [0, 0, 1],
          [0, 0, 0],
        ],
      },
    ]);
    await cancel(run.id);
  });

  it("REQ-283: another workspace's run is 404 to read or cancel and absent from the list", async () => {
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_evals_other', $1, 'Other')
       ON CONFLICT DO NOTHING`,
      [DEFAULT_ORG_ID],
    );
    await prod.tdb.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
       VALUES ('ws_evals_other', 'theirs', 1, 'p', '{}', '[{"id":"a","input":{},"expected":{"x":1}}]')`,
    );
    const theirs = 'evr_00000000-0000-4000-8000-0000000000aa';
    await prod.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total)
       VALUES ($1, 'ws_evals_other', 'theirs', 1, 1)`,
      [theirs],
    );
    expect((await get(`/ai/eval-runs/${theirs}`)).statusCode).toBe(404);
    expect((await cancel(theirs)).statusCode).toBe(404);
    const listed = EvalRunList.parse((await get('/ai/eval-runs')).json()).runs;
    expect(listed.some((r) => r.id === theirs)).toBe(false);
    const { rows } = await prod.tdb.pool.query<{ state: string }>(
      'SELECT state FROM eval_runs WHERE id = $1',
      [theirs],
    );
    expect(rows).toEqual([{ state: 'queued' }]);
  });

  it("REQ-283: a result can only be stored in its run's workspace", async () => {
    const run = await start('other');
    await expect(
      prod.tdb.pool.query(
        `INSERT INTO eval_results (run_id, workspace_id, case_index, case_id, outcome, output)
         VALUES ($1, 'ws_evals_other', 0, 'a', 'pass', '{}')`,
        [run.id],
      ),
    ).rejects.toThrow(/foreign key/);
    await cancel(run.id);
  });

  it('REQ-283: a run with no results has no pass rate and no latency', async () => {
    const run = await start('other');
    const detail = EvalRunDetail.parse((await get(`/ai/eval-runs/${run.id}`)).json());
    expect(detail.summary).toMatchObject({
      done: 0,
      pass_rate: null,
      latency_ms: null,
      cost_micros: '0',
    });
    await cancel(run.id);
  });

  it('REQ-283: runs list newest first and narrow to one suite', async () => {
    const all = EvalRunList.parse((await get('/ai/eval-runs')).json()).runs;
    expect(all.length).toBeGreaterThan(2);
    const created = all.map((r) => r.created_at);
    expect([...created].sort().reverse()).toEqual(created);
    const other = EvalRunList.parse((await get('/ai/eval-runs?suite=other')).json()).runs;
    expect(other.length).toBeGreaterThan(0);
    expect(other.every((r) => r.suite === 'other')).toBe(true);
    expect((await get('/ai/eval-runs?suite=Bad')).statusCode).toBe(400);
  });

  it('REQ-283: runs page past 100 by cursor, in a stable order, and a bad cursor is 400', async () => {
    const made = await post('/ai/eval-suites/pager', suiteBody());
    expect(made.statusCode, made.body).toBe(201);
    // 150 runs, 50 of them sharing one instant, so the id tiebreak is what keeps pages apart.
    await prod.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total, state, created_at, finished_at)
       SELECT 'evr_00000000-0000-0000-0000-' || lpad(n::text, 12, '0'), 'ws_default', 'pager', 1, 1,
              'cancelled', t, t
         FROM generate_series(1, 150) AS n,
              LATERAL (SELECT CASE WHEN n <= 50 THEN timestamptz '2026-01-01 00:00:00+00'
                   ELSE timestamptz '2026-02-01 00:00:00+00' + n * interval '1 second' END AS t) AS at`,
    );
    const first = EvalRunList.parse((await get('/ai/eval-runs?suite=pager')).json());
    expect(first.runs).toHaveLength(100);
    expect(first.next_cursor).not.toBeNull();
    const second = EvalRunList.parse(
      (
        await get(`/ai/eval-runs?suite=pager&cursor=${encodeURIComponent(first.next_cursor ?? '')}`)
      ).json(),
    );
    expect(second.runs).toHaveLength(50);
    expect(second.next_cursor).toBeNull();
    const ids = [...first.runs, ...second.runs].map((r) => r.id);
    // Newest first; within the shared instant, id descending.
    expect(ids).toEqual(
      Array.from(
        { length: 150 },
        (_, i) => `evr_00000000-0000-0000-0000-${String(150 - i).padStart(12, '0')}`,
      ),
    );
    const foreign = Buffer.from(JSON.stringify(['approvals', 'a', 'b'])).toString('base64url');
    for (const bad of ['!!', 'bm90LWpzb24', foreign]) {
      const res = await get(`/ai/eval-runs?suite=pager&cursor=${bad}`);
      expect(res.statusCode, bad).toBe(400);
      expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_request');
    }
  });

  it("REQ-283: another workspace's cursor pages only this workspace's runs", async () => {
    // Its own ws_default `pager` run, dated before the forged cursor, so the page has a known row.
    await prod.tdb.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
       VALUES ('ws_default', 'pager', 1, 'p', '{}', '[{"id":"a","input":{},"expected":{"x":1}}]')
       ON CONFLICT DO NOTHING`,
    );
    const ours = 'evr_00000000-0000-0000-0000-000000000201';
    await prod.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total, state, created_at, finished_at)
       VALUES ($1, 'ws_default', 'pager', 1, 1, 'cancelled', '2026-03-01 00:00:00+00', '2026-03-01 00:00:00+00')`,
      [ours],
    );
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_evals_other', $1, 'Other')
       ON CONFLICT DO NOTHING`,
      [DEFAULT_ORG_ID],
    );
    await prod.tdb.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
       VALUES ('ws_evals_other', 'pager', 1, 'p', '{}', '[{"id":"a","input":{},"expected":{"x":1}}]')
       ON CONFLICT DO NOTHING`,
    );
    await prod.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total, created_at)
       VALUES ('evr_11111111-0000-0000-0000-000000000001', 'ws_evals_other', 'pager', 1, 1, '2026-01-01 00:00:00+00')`,
    );
    const theirs = Buffer.from(
      JSON.stringify(['eval_runs', '2030-01-01T00:00:00.000000Z', 'evr_theirs_0002']),
    ).toString('base64url');
    const res = await get(`/ai/eval-runs?suite=pager&cursor=${theirs}`);
    expect(res.statusCode, res.body).toBe(200);
    const page = EvalRunList.parse(res.json());
    expect(page.runs.some((r) => r.id === ours)).toBe(true);
    expect(page.runs.some((r) => r.id === 'evr_11111111-0000-0000-0000-000000000001')).toBe(false);
  });

  it('REQ-283: cancel stops a queued or running run once, keeps its results, and is audited', async () => {
    const run = await start('triage');
    await result(run.id, 0, { outcome: 'pass', output: { category: 'billing' } });
    await prod.tdb.pool.query(
      `UPDATE eval_runs SET state = 'running', started_at = now(), lease_owner = 'w1',
         lease_expires_at = now() + interval '60 seconds' WHERE id = $1`,
      [run.id],
    );
    const res = await cancel(run.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(EvalRun.parse(res.json()).state).toBe('cancelled');
    const { rows } = await prod.tdb.pool.query<{ lease_owner: string | null }>(
      'SELECT lease_owner FROM eval_runs WHERE id = $1',
      [run.id],
    );
    expect(rows).toEqual([{ lease_owner: null }]);
    expect(EvalRunDetail.parse((await get(`/ai/eval-runs/${run.id}`)).json()).summary.done).toBe(1);

    const again = await cancel(run.id);
    expect(again.statusCode).toBe(409);
    expect(ErrorBody.parse(again.json()).error.code).toBe('eval_run_finished');
    expect((await cancel('evr_00000000-0000-4000-8000-00000000dead')).statusCode).toBe(404);
    expect((await cancel(run.id, viewer)).statusCode).toBe(403);

    const audit = await prod.tdb.pool.query<{ action: string; summary: unknown }>(
      `SELECT action, summary FROM audit_events WHERE target_id = $1 ORDER BY id`,
      [run.id],
    );
    expect(audit.rows).toEqual([
      { action: 'eval_run_started', summary: { suite: 'triage', version: 2, run_id: run.id } },
      { action: 'eval_run_cancelled', summary: { suite: 'triage', version: 2, run_id: run.id } },
    ]);
  });

  it('REQ-283: an unknown run is 404', async () => {
    expect((await get('/ai/eval-runs/evr_00000000-0000-4000-8000-00000000dead')).statusCode).toBe(
      404,
    );
  });

  it('REQ-283: with the flag off, and under graded, the run routes do not exist', async () => {
    for (const h of [noFlag, graded]) {
      expect((await get('/ai/eval-runs', {}, h)).statusCode).toBe(404);
      expect((await post('/ai/eval-suites/triage/runs', {}, {}, h)).statusCode).toBe(404);
    }
  });
});

describe('eval run compare (REQ-501)', () => {
  it('REQ-501: compares a run with an earlier one of the same suite, case by case', async () => {
    const before = await start('triage');
    await result(before.id, 0, { outcome: 'pass', output: { category: 'billing' } });
    await result(before.id, 1, { outcome: 'fail', output: { category: 'billing' } });
    await result(before.id, 2, { outcome: 'pass', output: { category: 'billing' } });
    await cancel(before.id);
    const after = await start('triage');
    await result(after.id, 0, { outcome: 'pass', output: { category: 'billing' } });
    await result(after.id, 1, { outcome: 'pass', output: { category: 'bug', urgent: true } });
    await result(after.id, 2, { outcome: 'error', error: 'ai_schema_invalid' });
    await result(after.id, 3, { outcome: 'pass', output: { category: 'bug' } });

    const res = await get(`/ai/eval-runs/${after.id}/compare?against=${before.id}`);
    expect(res.statusCode, res.body).toBe(200);
    const c = EvalRunComparison.parse(res.json());
    expect([c.base.id, c.head.id]).toEqual([before.id, after.id]);
    expect(c.counts).toEqual({ compared: 3, fixed: 1, broke: 1, answer_changed: 0, unchanged: 1 });
    expect(c.changes.map((x) => [x.case_id, x.change])).toEqual([
      ['crash', 'fixed'],
      ['late', 'broke'],
    ]);
    expect(c.changes[1]?.head).toEqual({
      outcome: 'error',
      output: null,
      mismatched: [],
      error_code: 'ai_schema_invalid',
    });
    expect(c.pass_rate.base).toBeCloseTo(2 / 3);
    expect(c.pass_rate.head).toBeCloseTo(2 / 3);
    expect(c.pass_rate.delta).toBeCloseTo(0);
    // The base run never scored "odd", so it is listed, not counted.
    expect(c.only_in_head).toEqual(['odd']);
    expect(c.only_in_base).toEqual([]);
    await cancel(after.id);
  });

  it('REQ-501: runs of different suites are 422 eval_runs_not_comparable; an unknown run is 404', async () => {
    const mine = await start('triage');
    const other = await start('other');
    const res = await get(`/ai/eval-runs/${mine.id}/compare?against=${other.id}`);
    expect(res.statusCode, res.body).toBe(422);
    expect(ErrorBody.parse(res.json()).error.code).toBe('eval_runs_not_comparable');
    const unknown = 'evr_00000000-0000-4000-8000-00000000dead';
    expect((await get(`/ai/eval-runs/${mine.id}/compare?against=${unknown}`)).statusCode).toBe(404);
    expect((await get(`/ai/eval-runs/${unknown}/compare?against=${mine.id}`)).statusCode).toBe(404);
    const missing = await get(`/ai/eval-runs/${mine.id}/compare`);
    expect(missing.statusCode).toBe(400);
    expect(ErrorBody.parse(missing.json()).error.details?.[0]?.path).toBe('querystring.against');
    await cancel(mine.id);
    await cancel(other.id);
  });

  it('REQ-501: a run compared with itself is 400 invalid_request at against', async () => {
    const mine = await start('triage');
    const res = await get(`/ai/eval-runs/${mine.id}/compare?against=${mine.id}`);
    expect(res.statusCode, res.body).toBe(400);
    const body = ErrorBody.parse(res.json());
    expect(body.error.code).toBe('invalid_request');
    expect(body.error.details?.map((d) => d.path)).toEqual(['querystring.against']);
    await cancel(mine.id);
  });

  it("REQ-501: another workspace's run can't be compared against", async () => {
    const mine = await start('triage');
    const theirs = 'evr_00000000-0000-4000-8000-0000000000ab';
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_evals_other', $1, 'Other')
       ON CONFLICT DO NOTHING`,
      [DEFAULT_ORG_ID],
    );
    await prod.tdb.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
       VALUES ('ws_evals_other', 'triage', 1, 'p', '{}', '[{"id":"a","input":{},"expected":{"x":1}}]')
       ON CONFLICT DO NOTHING`,
    );
    await prod.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total)
       VALUES ($1, 'ws_evals_other', 'triage', 1, 1)`,
      [theirs],
    );
    expect((await get(`/ai/eval-runs/${mine.id}/compare?against=${theirs}`)).statusCode).toBe(404);
    expect((await get(`/ai/eval-runs/${theirs}/compare?against=${mine.id}`)).statusCode).toBe(404);
    await cancel(mine.id);
  });

  it('REQ-501: with the flag off, and under graded, the compare route does not exist', async () => {
    for (const h of [noFlag, graded]) {
      expect((await get('/ai/eval-runs/x/compare?against=y', {}, h)).statusCode).toBe(404);
    }
  });
});
