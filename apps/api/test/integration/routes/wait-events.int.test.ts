import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  MAX_WAIT_EVENT_DELIVERIES,
  MAX_WAIT_EVENT_KEY_LENGTH,
  TriggerResponse,
  WAIT_EVENT_NAME_PATTERN,
  WAIT_EVENT_PAYLOAD_MAX_BYTES,
  WaitEventResponse,
  Waitpoint,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createApiKeyRepository,
  createAuditRepository,
  createMembersRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { EVENT_NAME_PATTERN, MAX_WAIT_KEY_LENGTH } from '@relay/engine';
import { sql } from 'kysely';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createAccessAdminService } from '../../../src/services/access-admin-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { failedRecoverySource } from '../../support/recovery-fixture.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { worker } from '../../support/pause.js';

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_LOCAL_LOGIN: 'true',
};
const JSON_TYPE = { 'content-type': 'application/json' };
const EVENT = 'customer.reply';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi({ env: PRODUCTION });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const w = () => worker(h.db);
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

async function waitingRun(key: string, timeoutMs = 60_000): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows/wf_slow_fulfillment/trigger',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: { order_id: key } }),
  });
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  await w().waitEvent(await w().claim(runId), timeoutMs, key);
  return runId;
}

const deliver = (body: unknown, headers: Record<string, string> = AUTH) =>
  h.app.inject({
    method: 'POST',
    url: '/wait-events',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify(body),
  });

const complete = (id: string, body?: unknown, headers: Record<string, string> = AUTH) =>
  h.app.inject({
    method: 'POST',
    url: `/waitpoints/${id}/complete`,
    headers: { ...headers, ...JSON_TYPE },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

async function state(runId: string) {
  const wp = await h.db
    .selectFrom('waitpoints')
    .select(['status', 'payload'])
    .where('run_id', '=', runId)
    .executeTakeFirstOrThrow();
  const job = await h.db
    .selectFrom('jobs')
    .select([
      'state',
      sql<boolean>`run_at + priority_ms * interval '1 millisecond' <= now()`.as('due'),
    ])
    .where('run_id', '=', runId)
    .executeTakeFirstOrThrow();
  return { ...wp, job: job.state, due: job.due };
}

async function keyWith(scope: string): Promise<Record<string, string>> {
  const minted = mintApiKey('test');
  await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
    id: `key_wait_${scope.replace(':', '_')}_${String(Date.now())}`,
    name: scope,
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: [scope],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

let seq = 0;
/** A signed-in user with `role`, given a session row directly; returns their email and headers. */
async function member(
  role: WorkspaceRole,
): Promise<{ email: string; headers: Record<string, string> }> {
  seq += 1;
  const email = `wait${String(seq)}@example.com`;
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email,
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
    email,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

const grantEditor = async (email: string, workflowId: string) => {
  const granted = await createAccessAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      members: createMembersRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
  }).grant(email, workflowId, 'editor');
  expect(granted.ok).toBe(true);
};

describe('wait_event delivery (production)', () => {
  it('REQ-284: the contract repeats the engine event name and key rules', () => {
    expect(WAIT_EVENT_NAME_PATTERN.source).toBe(EVENT_NAME_PATTERN.source);
    expect(MAX_WAIT_EVENT_KEY_LENGTH).toBe(MAX_WAIT_KEY_LENGTH);
  });

  it('REQ-284: POST /wait-events delivers to every run waiting on the name and key and makes each due now', async () => {
    const a = await waitingRun('ord_deliver');
    const b = await waitingRun('ord_deliver');
    const other = await waitingRun('ord_other');
    const res = await deliver({ name: EVENT, key: 'ord_deliver', payload: { text: 'yes' } });
    expect(res.statusCode, res.body).toBe(200);
    const body = WaitEventResponse.parse(res.json());
    expect(body.truncated).toBe(false);
    expect(body.delivered).toEqual([
      { waitpoint_id: `wpt_${a}`, run_id: a },
      { waitpoint_id: `wpt_${b}`, run_id: b },
    ]);
    for (const runId of [a, b]) {
      expect(await state(runId)).toEqual({
        status: 'received',
        payload: { text: 'yes' },
        job: 'ready',
        due: true,
      });
    }
    expect(await state(other)).toMatchObject({ status: 'pending', due: false });
  });

  it('REQ-284: a second delivery finds nothing, and so does a delivery with no match', async () => {
    const runId = await waitingRun('ord_twice');
    expect((await deliver({ name: EVENT, key: 'ord_twice' })).json()).toMatchObject({
      delivered: [{ run_id: runId }],
    });
    expect(await state(runId)).toMatchObject({ status: 'received', payload: null });
    for (const body of [
      { name: EVENT, key: 'ord_twice' },
      { name: 'other.event', key: 'ord_twice' },
    ]) {
      const res = await deliver(body);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ delivered: [], truncated: false });
    }
  });

  it('REQ-284: a waitpoint past its deadline is not delivered, even before the worker settles it', async () => {
    const runId = await waitingRun('ord_late');
    await h.db
      .updateTable('waitpoints')
      .set({ deadline_at: sql<Date>`now() - interval '1 second'` })
      .where('run_id', '=', runId)
      .execute();
    expect((await deliver({ name: EVENT, key: 'ord_late' })).json()).toEqual({
      delivered: [],
      truncated: false,
    });
    const res = await complete(`wpt_${runId}`);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('waitpoint_not_pending');
    expect(await state(runId)).toMatchObject({ status: 'pending' });
  });

  it('REQ-284: POST /waitpoints/{id}/complete receives one waitpoint, and a second complete is 409', async () => {
    const runId = await waitingRun('ord_complete');
    const first = await complete(`wpt_${runId}`, { payload: { ok: true } });
    expect(first.statusCode, first.body).toBe(200);
    expect(Waitpoint.parse(first.json())).toMatchObject({
      id: `wpt_${runId}`,
      run_id: runId,
      node_id: 'wait',
      step_seq: 1,
      event: EVENT,
      key: 'ord_complete',
      status: 'received',
    });
    expect(await state(runId)).toEqual({
      status: 'received',
      payload: { ok: true },
      job: 'ready',
      due: true,
    });
    const second = await complete(`wpt_${runId}`);
    expect(second.statusCode).toBe(409);
    expect(errorOf(second.body).code).toBe('waitpoint_not_pending');
    expect(await state(runId)).toMatchObject({ payload: { ok: true } });
  });

  it('REQ-284: complete takes no body, null or an empty object', async () => {
    for (const body of [undefined, null, {}]) {
      const runId = await waitingRun('ord_nobody');
      const res = await complete(`wpt_${runId}`, body);
      expect(res.statusCode, res.body).toBe(200);
      expect(await state(runId)).toMatchObject({ status: 'received', payload: null });
    }
  });

  it('REQ-284: a cancelled run takes no event', async () => {
    const runId = await waitingRun('ord_cancelled');
    const cancel = await h.app.inject({
      method: 'POST',
      url: `/runs/${runId}/cancel`,
      headers: { ...AUTH, ...JSON_TYPE },
    });
    expect(cancel.statusCode).toBe(200);
    expect((await deliver({ name: EVENT, key: 'ord_cancelled' })).json()).toMatchObject({
      delivered: [],
    });
    expect((await complete(`wpt_${runId}`)).statusCode).toBe(409);
  });

  it('REQ-284: an unknown waitpoint, or one in another workspace, is 404', async () => {
    expect((await complete('wpt_missing')).statusCode).toBe(404);
    await h.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_wait_other', $1, 'Other')`,
      [DEFAULT_ORG_ID],
    );
    const { source: runId } = await failedRecoverySource(h.tdb.pool, {
      workspaceId: 'ws_wait_other',
    });
    // Live and waiting, as the worker would leave it in that workspace.
    await h.tdb.pool.query(
      `UPDATE runs SET status = 'running', finished_at = NULL, error = NULL WHERE id = $1`,
      [runId],
    );
    await h.tdb.pool.query(
      `INSERT INTO waitpoints (id, run_id, workspace_id, node_id, step_seq, event_name, match_key, deadline_at)
       VALUES ($1, $2, 'ws_wait_other', 'wait', 9, $3, 'ord_elsewhere', now() + interval '1 hour')`,
      [`wpt_${runId}`, runId, EVENT],
    );
    const res = await complete(`wpt_${runId}`);
    expect(res.statusCode).toBe(404);
    expect(errorOf(res.body).code).toBe('not_found');
    expect((await deliver({ name: EVENT, key: 'ord_elsewhere' })).json()).toMatchObject({
      delivered: [],
    });
    const row = await h.db
      .selectFrom('waitpoints')
      .select('status')
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('pending');
  });

  it('REQ-284: the body is checked: event name, key length, payload size and unknown fields', async () => {
    const big = 'x'.repeat(WAIT_EVENT_PAYLOAD_MAX_BYTES);
    for (const body of [
      { name: '-starts-badly', key: 'k' },
      { name: EVENT, key: '' },
      { name: EVENT, key: 'k'.repeat(MAX_WAIT_EVENT_KEY_LENGTH + 1) },
      { name: EVENT, key: 'k', payload: { big } },
      { name: EVENT, key: 'k', payload: [1] },
      { name: EVENT, key: 'k', extra: true },
    ]) {
      const res = await deliver(body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect((await complete('wpt_any', { payload: { big } })).statusCode).toBe(400);
  });

  it('REQ-284: one call wakes at most the cap and says it was cut short', async () => {
    const key = 'ord_many';
    const runIds: string[] = [];
    for (let i = 0; i <= MAX_WAIT_EVENT_DELIVERIES; i++) runIds.push(await waitingRun(key));
    const first = WaitEventResponse.parse((await deliver({ name: EVENT, key })).json());
    expect(first.delivered).toHaveLength(MAX_WAIT_EVENT_DELIVERIES);
    expect(first.truncated).toBe(true);
    const rest = WaitEventResponse.parse((await deliver({ name: EVENT, key })).json());
    expect(rest).toEqual({
      delivered: [{ waitpoint_id: `wpt_${runIds.at(-1) ?? ''}`, run_id: runIds.at(-1) }],
      truncated: false,
    });
  }, 60_000);

  it('REQ-284: delivery needs runs:write; a runs:read key is 403 and writes nothing', async () => {
    const runId = await waitingRun('ord_scoped');
    const read = await keyWith('runs:read');
    expect((await deliver({ name: EVENT, key: 'ord_scoped' }, read)).statusCode).toBe(403);
    expect((await complete(`wpt_${runId}`, undefined, read)).statusCode).toBe(403);
    expect(await state(runId)).toMatchObject({ status: 'pending' });
    const write = await keyWith('runs:write');
    expect((await complete(`wpt_${runId}`, undefined, write)).statusCode).toBe(200);
  });

  it('REQ-284: a person needs the editor role; a viewer, even with an editor grant on the run workflow, is 403', async () => {
    const runId = await waitingRun('ord_people');
    const viewer = await member('viewer');
    await grantEditor(viewer.email, 'wf_slow_fulfillment');
    expect((await deliver({ name: EVENT, key: 'ord_people' }, viewer.headers)).statusCode).toBe(
      403,
    );
    expect((await complete(`wpt_${runId}`, undefined, viewer.headers)).statusCode).toBe(403);
    expect(await state(runId)).toMatchObject({ status: 'pending' });
    const editor = await member('editor');
    const res = await complete(`wpt_${runId}`, undefined, editor.headers);
    expect(res.statusCode, res.body).toBe(200);
  });

  it('REQ-284: a payload of exactly 64 KiB is accepted', async () => {
    const runId = await waitingRun('ord_edge');
    // {"p":"..."} is 8 bytes of JSON around the string.
    const payload = { p: 'x'.repeat(WAIT_EVENT_PAYLOAD_MAX_BYTES - 8) };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBe(WAIT_EVENT_PAYLOAD_MAX_BYTES);
    const res = await complete(`wpt_${runId}`, { payload });
    expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
    const over = await complete(`wpt_${runId}`, { payload: { p: `${payload.p}x` } });
    expect(over.statusCode).toBe(400);
  });

  it('REQ-284: a completion is audited without its payload', async () => {
    const runId = await waitingRun('ord_audit_complete');
    await complete(`wpt_${runId}`, { payload: { secret: 'do-not-log' } });
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['area', 'action', 'target_type', 'summary'])
      .where('target_id', '=', `wpt_${runId}`)
      .execute();
    expect(rows).toEqual([
      {
        area: 'runs',
        action: 'waitpoint_completed',
        target_type: 'waitpoint',
        summary: { run_id: runId, node_id: 'wait', event: EVENT },
      },
    ]);
  });

  it('REQ-284: each delivery is audited without its payload', async () => {
    const runId = await waitingRun('ord_audit');
    await deliver({ name: EVENT, key: 'ord_audit', payload: { secret: 'do-not-log' } });
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['area', 'action', 'target_type', 'target_id', 'summary'])
      .where('target_id', '=', `wpt_${runId}`)
      .execute();
    expect(rows).toEqual([
      {
        area: 'runs',
        action: 'event_delivered',
        target_type: 'waitpoint',
        target_id: `wpt_${runId}`,
        summary: { run_id: runId, node_id: 'wait', event: EVENT },
      },
    ]);
  });
});

describe('wait_event delivery is absent elsewhere', () => {
  it.each([
    ['graded', {}],
    ['production without the extension catalog', { RELAY_PROFILE: 'production' }],
  ])('REQ-284: under %s neither route exists', async (_name, env) => {
    const api = await startApi({ env, database: h.tdb });
    try {
      for (const url of ['/wait-events', '/waitpoints/wpt_x/complete']) {
        const res = await api.app.inject({
          method: 'POST',
          url,
          headers: { ...AUTH, ...JSON_TYPE },
          payload: JSON.stringify({ name: EVENT, key: 'k' }),
        });
        expect(res.statusCode, url).toBe(404);
      }
    } finally {
      await api.close();
    }
  });
});
