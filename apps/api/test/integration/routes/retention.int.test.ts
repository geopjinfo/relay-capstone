import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, RetentionSettings, TriggerResponse } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const WF = 'wf_retention';

let prod: ApiHarness;
let graded: ApiHarness;
let off: ApiHarness;
let noLogin: ApiHarness;
beforeAll(async () => {
  [prod, graded, off, noLogin] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_PURGE_BATCH: '2' } }),
    startApi(),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_RETENTION: 'false' } }),
    startApi({ env: { RELAY_PROFILE: 'production' }, purgeLogin: false }),
  ]);
  const def = {
    id: WF,
    name: 'Retention',
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'm' },
        next: null,
      },
    ],
  };
  for (const [url, body] of [
    ['/workflows', def],
    [`/workflows/${WF}/publish`, undefined],
  ] as const) {
    const res = await prod.app.inject({
      method: 'POST',
      url,
      headers: JSON_HEADERS,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
  }
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close(), off.close(), noLogin.close()]);
});

const get = (h: ApiHarness, headers: Record<string, string> = AUTH) =>
  h.app.inject({ method: 'GET', url: '/settings/retention', headers });
const put = (h: ApiHarness, body: unknown, headers: Record<string, string> = JSON_HEADERS) =>
  h.app.inject({
    method: 'PUT',
    url: '/settings/retention',
    headers,
    payload: JSON.stringify(body),
  });

/** A run of the test workflow; with `daysAgo`, finished as failed that long ago. */
async function runOf(daysAgo?: number): Promise<string> {
  const res = await prod.app.inject({
    method: 'POST',
    url: `/workflows/${WF}/trigger`,
    headers: JSON_HEADERS,
    payload: JSON.stringify({ input: {} }),
  });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  if (daysAgo !== undefined) {
    await sql`UPDATE runs SET status = 'failed',
                finished_at = now() - make_interval(days => ${daysAgo})
              WHERE id = ${runId}`.execute(prod.db);
    await sql`UPDATE jobs SET state = 'done' WHERE run_id = ${runId}`.execute(prod.db);
  }
  return runId;
}

async function exists(runId: string): Promise<boolean> {
  const r = await sql<{
    n: number;
  }>`SELECT count(*)::int AS n FROM runs WHERE id = ${runId}`.execute(prod.db);
  return r.rows[0]?.n === 1;
}

async function dataAudit(action: string) {
  const r = await sql<{ actor_type: string; target_id: string; summary: unknown }>`
    SELECT actor_type, target_id, summary FROM audit_events
    WHERE area = 'data' AND action = ${action} ORDER BY id`.execute(prod.db);
  return r.rows;
}

function job(h: ApiHarness) {
  if (h.retentionJob === undefined) throw new Error('no retention job under production');
  return h.retentionJob;
}

describe('run retention (REQ-267)', () => {
  it('REQ-267: keeps every run until an admin sets a retention, and records each change', async () => {
    const old = await runOf(400);
    expect(RetentionSettings.parse(JSON.parse((await get(prod)).body))).toEqual({
      run_retention_days: null,
    });
    // Null keeps everything (D-123): a pass deletes nothing.
    expect(await job(prod).pass()).toBe(0);
    expect(await exists(old)).toBe(true);

    const set = await put(prod, { run_retention_days: 30 });
    expect(set.statusCode, set.body).toBe(200);
    expect(JSON.parse(set.body)).toEqual({ run_retention_days: 30 });
    expect(JSON.parse((await get(prod)).body)).toEqual({ run_retention_days: 30 });
    expect(await dataAudit('retention_changed')).toEqual([
      {
        actor_type: 'demo_token',
        target_id: DEFAULT_SCOPE.workspaceId,
        summary: { run_retention_days: { before: null, after: 30 } },
      },
    ]);
  });

  it('REQ-267: a pass deletes finished runs past the retention in batches, audits each, and keeps the rest', async () => {
    expect((await put(prod, { run_retention_days: 30 })).statusCode).toBe(200);
    const olds = [await runOf(60), await runOf(50), await runOf(40)];
    const recent = await runOf(10);
    const live = await runOf();
    const before = (await dataAudit('purge_batch')).length;
    // The batch is 2, so three old runs (and any left by the test before) take two batches.
    const purged = await job(prod).pass();
    expect(purged).toBeGreaterThanOrEqual(3);
    for (const id of olds) expect(await exists(id)).toBe(false);
    expect(await exists(recent)).toBe(true);
    expect(await exists(live)).toBe(true);
    const rows = (await dataAudit('purge_batch')).slice(before);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]).toMatchObject({
      actor_type: 'system',
      target_id: DEFAULT_SCOPE.workspaceId,
      summary: { older_than_days: 30, purged: 2, held: 0 },
    });
    expect(await prod.metrics.registry.getSingleMetricAsString('relay_runs_purged_total')).toMatch(
      new RegExp(`relay_runs_purged_total ${String(purged)}`),
    );
    // Audit rows are never purged with runs (REQ-215b).
    expect((await dataAudit('retention_changed')).length).toBeGreaterThan(0);
    expect(await job(prod).pass()).toBe(0);
  });

  it('REQ-267: null turns the purge off again', async () => {
    expect((await put(prod, { run_retention_days: null })).statusCode).toBe(200);
    const old = await runOf(400);
    expect(await job(prod).pass()).toBe(0);
    expect(await exists(old)).toBe(true);
  });

  it('REQ-267: refuses a retention out of range or an unknown field', async () => {
    for (const body of [
      { run_retention_days: 0 },
      { run_retention_days: 3651 },
      { run_retention_days: 1.5 },
      { run_retention_days: '30' },
      { run_retention_days: 30, extra: true },
      {},
    ]) {
      expect((await put(prod, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('REQ-267: an API key can never read or change retention, whatever its scopes', async () => {
    const k = mintApiKey('test');
    await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
      id: 'key_retention',
      name: 'retention',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: ['runs:read', 'runs:write', 'workflows:write', 'approvals:decide'],
      createdByUserId: null,
      expiresAt: null,
    });
    const headers = { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' };
    expect((await get(prod, headers)).statusCode).toBe(403);
    expect((await put(prod, { run_retention_days: 1 }, headers)).statusCode).toBe(403);
  });

  it('REQ-267: graded, and production with RELAY_RETENTION off, have no retention routes or job', async () => {
    for (const h of [graded, off]) {
      expect((await get(h)).statusCode).toBe(404);
      expect((await put(h, { run_retention_days: 30 })).statusCode).toBe(404);
      expect(h.retentionJob).toBeUndefined();
    }
  });

  it('REQ-267: without a purge login no job runs, and a retention can be cleared but not set', async () => {
    expect(noLogin.retentionJob).toBeUndefined();
    const refused = await put(noLogin, { run_retention_days: 30 });
    expect(refused.statusCode).toBe(409);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error.code).toBe('retention_unavailable');
    expect(JSON.parse((await get(noLogin)).body)).toEqual({ run_retention_days: null });
    expect((await put(noLogin, { run_retention_days: null })).statusCode).toBe(200);
  });
});
