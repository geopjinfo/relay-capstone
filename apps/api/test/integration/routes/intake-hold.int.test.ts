import { CreatedApiKey, IntakeHoldReleased, IntakeHoldState, RecoveryChild } from '@relay/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-385 (D-1699): PUT/DELETE/GET /workflows/{id}/intake-hold, production with RELAY_INTAKE_HOLD.
const JSON_TYPE = { 'content-type': 'application/json' };
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_INTAKE_HOLD: 'true',
  RELAY_RECOVERY: 'true',
  RELAY_MAX_HELD_RUNS: '2',
};

let h: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [h, off, graded] = await Promise.all([
    startRecoveryApi({ env: ENV }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([h.close(), off.close(), graded.close()]);
});

type Auth = Record<string, string>;

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Hold ${id}`,
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  };
}

async function published(id: string, api = h): Promise<string> {
  const made = await api.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify(def(id)),
  });
  expect(made.statusCode, made.body).toBe(201);
  const pub = await api.app.inject({
    method: 'POST',
    url: `/workflows/${id}/publish`,
    headers: AUTH,
  });
  expect(pub.statusCode, pub.body).toBe(200);
  return id;
}

async function key(name: string, scopes: readonly string[]): Promise<Auth> {
  const made = await h.app.inject({
    method: 'POST',
    url: '/api-keys',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ name, scopes }),
  });
  expect(made.statusCode, made.body).toBe(201);
  return { authorization: `Bearer ${CreatedApiKey.parse(JSON.parse(made.body)).key}` };
}

const place = (id: string, body: unknown = {}, auth: Auth = AUTH, api = h) =>
  api.app.inject({
    method: 'PUT',
    url: `/workflows/${id}/intake-hold`,
    headers: { ...auth, ...JSON_TYPE },
    payload: JSON.stringify(body),
  });
const release = (id: string, auth: Auth = AUTH) =>
  h.app.inject({ method: 'DELETE', url: `/workflows/${id}/intake-hold`, headers: auth });
const read = (id: string) =>
  h.app.inject({ method: 'GET', url: `/workflows/${id}/intake-hold`, headers: AUTH });
const trigger = (id: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/trigger`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });

async function jobOf(runId: string) {
  const { rows } = await h.tdb.pool.query<{ state: string; held: boolean }>(
    `SELECT state, intake_held_at IS NOT NULL AS held FROM jobs WHERE run_id = $1`,
    [runId],
  );
  return rows[0];
}

const runIdOf = (body: string): string => {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null || !('run_id' in parsed)) {
    throw new Error(`no run_id in ${body}`);
  }
  return String(parsed.run_id);
};

describe('intake hold routes (REQ-385)', () => {
  it('REQ-385: runs triggered while held are accepted and wait parked; release readies them', async () => {
    const id = await published('wf_hold_basic');
    const placed = await place(id, { reason: 'vendor outage' });
    expect(placed.statusCode, placed.body).toBe(200);
    expect(IntakeHoldState.parse(placed.json())).toMatchObject({
      held: true,
      reason: 'vendor outage',
      runs_held: 0,
    });

    const first = await trigger(id);
    expect(first.statusCode, first.body).toBe(202);
    const run = runIdOf(first.body);
    expect(await jobOf(run)).toEqual({ state: 'parked', held: true });
    expect(IntakeHoldState.parse((await read(id)).json())).toMatchObject({
      held: true,
      runs_held: 1,
    });

    const released = await release(id);
    expect(released.statusCode, released.body).toBe(200);
    expect(IntakeHoldReleased.parse(released.json())).toEqual({ held: false, runs_released: 1 });
    expect(await jobOf(run)).toEqual({ state: 'ready', held: false });
    expect(IntakeHoldState.parse((await read(id)).json())).toMatchObject({
      held: false,
      held_at: null,
      runs_held: 0,
    });
    expect((await release(id)).statusCode).toBe(404);
  });

  it('REQ-385: a hold parks runs already queued; a second PUT keeps the first hold', async () => {
    const id = await published('wf_hold_queued');
    const before = runIdOf((await trigger(id)).body);
    expect(await jobOf(before)).toEqual({ state: 'ready', held: false });
    const one = IntakeHoldState.parse((await place(id, { reason: 'first' })).json());
    expect(one.runs_held).toBe(1);
    expect(await jobOf(before)).toEqual({ state: 'parked', held: true });
    const two = IntakeHoldState.parse((await place(id, { reason: 'second' })).json());
    expect(two).toMatchObject({ held_at: one.held_at, reason: 'first', runs_held: 0 });
    await release(id);
  });

  it('REQ-385: past RELAY_MAX_HELD_RUNS a held workflow refuses a trigger with 503 queue_full', async () => {
    const id = await published('wf_hold_cap');
    await place(id);
    expect((await trigger(id)).statusCode).toBe(202);
    expect((await trigger(id)).statusCode).toBe(202);
    const refused = await trigger(id);
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['retry-after']).toBe('300');
    expect(refused.json()).toMatchObject({ error: { code: 'queue_full' } });
    const { rows } = await h.tdb.pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM runs WHERE workflow_id = $1',
      [id],
    );
    expect(rows[0]?.n).toBe('2');
    expect(IntakeHoldReleased.parse((await release(id)).json()).runs_released).toBe(2);
  });

  it('REQ-385: a recovery of a held workflow waits parked until release', async () => {
    const { source, workflow } = await failedRecoverySource(h.tdb.pool);
    await place(workflow);
    const recovered = await h.app.inject({
      method: 'POST',
      url: `/runs/${source}/recover`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(recovered.statusCode, recovered.body).toBe(202);
    const child = RecoveryChild.parse(recovered.json()).run_id;
    expect(await jobOf(child)).toEqual({ state: 'parked', held: true });
    await release(workflow);
    expect(await jobOf(child)).toEqual({ state: 'ready', held: false });
  });

  it('REQ-385: a recovery of a held workflow past the cap gets the held refusal', async () => {
    const { source, workflow } = await failedRecoverySource(h.tdb.pool);
    await place(workflow);
    // Two held runs of the workflow fill the cap of 2.
    for (const n of ['1', '2']) {
      const id = `run_00000000-0000-4000-8000-00000000038${n}`;
      await h.tdb.pool.query(
        `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                           input, trace_id)
         SELECT $1, id, workspace_id, definition, 'queued', 'manual', '{}', repeat('a', 32)
           FROM workflows WHERE id = $2`,
        [id, workflow],
      );
      await h.tdb.pool.query(
        `INSERT INTO jobs (run_id, workspace_id, state, intake_held_at)
         VALUES ($1, 'ws_default', 'parked', now())`,
        [id],
      );
    }
    const refused = await h.app.inject({
      method: 'POST',
      url: `/runs/${source}/recover`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ confirm: true }),
    });
    expect(refused.statusCode, refused.body).toBe(503);
    expect(refused.headers['retry-after']).toBe('300');
    expect(refused.body).toContain('on hold with 2 or more runs waiting');
    expect(IntakeHoldReleased.parse((await release(workflow)).json()).runs_released).toBe(2);
  });

  it('REQ-385: DELETE releases held runs left behind with no hold row (a crashed release)', async () => {
    const id = await published('wf_hold_leftover');
    await place(id);
    const run = runIdOf((await trigger(id)).body);
    await h.tdb.pool.query('DELETE FROM workflow_intake_holds WHERE workflow_id = $1', [id]);
    expect(IntakeHoldState.parse((await read(id)).json())).toMatchObject({
      held: false,
      runs_held: 1,
    });
    expect(IntakeHoldReleased.parse((await release(id)).json()).runs_released).toBe(1);
    expect(await jobOf(run)).toEqual({ state: 'ready', held: false });
  });

  it('REQ-385: placing and releasing are audited and need the workflows:write key scope', async () => {
    const id = await published('wf_hold_scope');
    const reader = await key('hold-reader', ['workflows:read']);
    expect((await place(id, {}, reader)).statusCode).toBe(403);
    expect((await release(id, reader)).statusCode).toBe(403);
    const publisher = await key('hold-publisher', ['workflows:read', 'workflows:write']);
    expect((await place(id, { reason: 'deploy' }, publisher)).statusCode).toBe(200);
    expect((await release(id, publisher)).statusCode).toBe(200);
    const { rows } = await h.tdb.pool.query<{ action: string; summary: Record<string, unknown> }>(
      `SELECT action, summary FROM audit_events WHERE target_id = $1
        AND action IN ('intake_held', 'intake_released') ORDER BY id`,
      [id],
    );
    expect(rows).toEqual([
      { action: 'intake_held', summary: { runs_held: 0, reason: 'deploy' } },
      { action: 'intake_released', summary: { hold_removed: true } },
    ]);
  });

  it('REQ-385: an unknown workflow is 404; a reason over 200 characters is 400', async () => {
    expect((await place('wf_nope')).statusCode).toBe(404);
    expect((await read('wf_nope')).statusCode).toBe(404);
    expect((await release('wf_nope')).statusCode).toBe(404);
    const id = await published('wf_hold_reason');
    expect((await place(id, { reason: 'x'.repeat(201) })).statusCode).toBe(400);
  });

  it('REQ-385: the routes are absent with the flag off and under the graded profile', async () => {
    const id = await published('wf_hold_off', off);
    expect((await place(id, {}, AUTH, off)).statusCode).toBe(404);
    expect((await place('wf_any', {}, AUTH, graded)).statusCode).toBe(404);
  });
});
