import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, EvalRunDetail, EvalSchedule, type WorkspaceRole } from '@relay/contract';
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

// REQ-500 part two, D-1676: a suite's cron schedule, saved, read, paused and removed through the
// api. The worker fires it (apps/worker eval-schedules.int.test.ts); here a fired run is inserted
// the way the worker queues it, to show the run carries its occurrence.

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
  editor = (await member(prod, 'editor')).headers;
  viewer = (await member(prod, 'viewer')).headers;
  const res = await prod.app.inject({
    method: 'POST',
    url: '/ai/eval-suites/triage',
    headers: editor,
    payload: {
      expectedVersion: 0,
      prompt: 'Classify {{trigger.body.s}}',
      output_schema: {
        type: 'object',
        properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
      },
      model: null,
      cases: [{ id: 'a', input: { s: 'Refund' }, expected: { category: 'billing' } }],
    },
  });
  expect(res.statusCode, res.body).toBe(201);
});
afterAll(async () => {
  await Promise.all([prod.close(), noFlag.close(), graded.close()]);
});

const URL_ = '/ai/eval-suites/triage/schedule';
const put = (payload: object, headers = editor, url = URL_, h = prod) =>
  h.app.inject({ method: 'PUT', url, headers, payload });
const get = (url = URL_, headers = viewer, h = prod) =>
  h.app.inject({ method: 'GET', url, headers });
const del = (url = URL_, headers = editor, h = prod) =>
  h.app.inject({ method: 'DELETE', url, headers });

describe('eval schedules (REQ-500)', () => {
  it('REQ-500: saving a schedule answers 201, then 200, with the next occurrence in its zone', async () => {
    const before = Date.now();
    const created = await put({ cron: '30 6 * * 1', timezone: 'Asia/Dubai' });
    expect(created.statusCode, created.body).toBe(201);
    const s = EvalSchedule.parse(created.json());
    expect(s).toMatchObject({
      suite: 'triage',
      cron: '30 6 * * 1',
      timezone: 'Asia/Dubai',
      paused: false,
      last_fired_at: null,
      last_run_id: null,
    });
    // Monday 06:30 in Dubai is 02:30 UTC, within the coming week.
    const next = new Date(s.next_fire_at ?? '');
    expect(next.getUTCDay()).toBe(1);
    expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([2, 30]);
    expect(next.getTime()).toBeGreaterThan(before);
    expect(next.getTime()).toBeLessThanOrEqual(before + 7 * 24 * 3_600_000);

    const updated = await put({ cron: '0 * * * *' });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(EvalSchedule.parse(updated.json())).toMatchObject({
      cron: '0 * * * *',
      timezone: 'UTC',
    });
    expect(EvalSchedule.parse((await get()).json()).cron).toBe('0 * * * *');
  });

  it('REQ-500: a paused schedule has no next occurrence until it is resumed', async () => {
    const paused = EvalSchedule.parse((await put({ cron: '0 * * * *', paused: true })).json());
    expect(paused).toMatchObject({ paused: true, next_fire_at: null });
    const resumed = EvalSchedule.parse((await put({ cron: '0 * * * *' })).json());
    expect(resumed.paused).toBe(false);
    expect(resumed.next_fire_at).not.toBeNull();
  });

  it('REQ-500: a bad cron or zone is 422 invalid_eval_schedule naming the field', async () => {
    for (const [payload, path] of [
      [{ cron: '* * * * * *' }, 'cron'],
      [{ cron: '61 * * * *' }, 'cron'],
      [{ cron: '0 * * * *', timezone: 'Mars/Olympus' }, 'timezone'],
    ] as const) {
      const res = await put(payload);
      expect(res.statusCode, res.body).toBe(422);
      const body = ErrorBody.parse(res.json());
      expect(body.error.code).toBe('invalid_eval_schedule');
      expect(body.error.details?.[0]?.path).toBe(path);
    }
    expect((await put({ cron: '0 * * * *', extra: 1 })).statusCode).toBe(400);
  });

  it('REQ-500: a valid cron that never fires is 422 on cron, paused or not, and saves nothing', async () => {
    const before = EvalSchedule.parse((await put({ cron: '0 * * * *' })).json());
    for (const paused of [false, true]) {
      const res = await put({ cron: '0 0 30 2 *', paused });
      expect(res.statusCode, res.body).toBe(422);
      const body = ErrorBody.parse(res.json());
      expect(body.error.code).toBe('invalid_eval_schedule');
      expect(body.error.details?.[0]?.path).toBe('cron');
    }
    expect(EvalSchedule.parse((await get()).json())).toMatchObject({
      cron: before.cron,
      paused: false,
    });
  });

  it('REQ-500: an unknown suite is 404, and a viewer can read but not save or remove', async () => {
    expect(
      (await put({ cron: '0 * * * *' }, editor, '/ai/eval-suites/nobody/schedule')).statusCode,
    ).toBe(404);
    expect((await get('/ai/eval-suites/nobody/schedule')).statusCode).toBe(404);
    expect((await put({ cron: '0 * * * *' }, viewer)).statusCode).toBe(403);
    expect((await del(URL_, viewer)).statusCode).toBe(403);
    expect((await get()).statusCode).toBe(200);
  });

  it('REQ-500: a run fired by the schedule reads back with its occurrence', async () => {
    const at = new Date('2026-12-07T02:30:00.000Z');
    const id = `evr_${randomUUID()}`;
    await prod.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total, scheduled_for)
       VALUES ($1, 'ws_default', 'triage', 1, 1, $2)`,
      [id, at],
    );
    const res = await get(`/ai/eval-runs/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    const run = EvalRunDetail.parse(res.json());
    expect(run.scheduled_for).toBe(at.toISOString());
    await prod.app.inject({ method: 'POST', url: `/ai/eval-runs/${id}/cancel`, headers: editor });
  });

  it("REQ-500: another workspace's schedule is invisible", async () => {
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_sched_other', $1, 'Other')
       ON CONFLICT DO NOTHING`,
      [DEFAULT_ORG_ID],
    );
    await prod.tdb.pool.query(
      `INSERT INTO eval_schedules (workspace_id, suite_name, cron, next_fire_at)
       VALUES ('ws_sched_other', 'theirs', '0 * * * *', now())`,
    );
    expect((await get('/ai/eval-suites/theirs/schedule')).statusCode).toBe(404);
    expect((await del('/ai/eval-suites/theirs/schedule')).statusCode).toBe(404);
    const { rows } = await prod.tdb.pool.query(
      `SELECT 1 FROM eval_schedules WHERE workspace_id = 'ws_sched_other'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('REQ-500: removing a schedule answers 204 once, and saves and removals are audited', async () => {
    expect((await del()).statusCode).toBe(204);
    expect((await del()).statusCode).toBe(404);
    expect((await get()).statusCode).toBe(404);
    const audit = await prod.tdb.pool.query<{ action: string; summary: Record<string, unknown> }>(
      `SELECT action, summary FROM audit_events WHERE action LIKE 'eval_schedule_%' AND target_id = 'triage'
        ORDER BY id`,
    );
    const actions = audit.rows.map((r) => r.action);
    expect(actions.at(-1)).toBe('eval_schedule_removed');
    expect(actions.filter((a) => a === 'eval_schedule_saved').length).toBeGreaterThanOrEqual(4);
    expect(audit.rows[0]?.summary).toMatchObject({
      suite: 'triage',
      cron: '30 6 * * 1',
      timezone: 'Asia/Dubai',
      paused: false,
    });
  });

  it('REQ-500: with the flag off, and under graded, the schedule routes do not exist', async () => {
    for (const h of [noFlag, graded]) {
      expect((await get(URL_, {}, h)).statusCode).toBe(404);
      expect((await put({ cron: '0 * * * *' }, {}, URL_, h)).statusCode).toBe(404);
      expect((await del(URL_, {}, h)).statusCode).toBe(404);
    }
  });
});
