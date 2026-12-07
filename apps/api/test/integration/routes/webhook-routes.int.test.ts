import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalKeyWrapper, dataKeyAad, open, secretAad } from '@relay/clients';
import {
  ErrorBody,
  TriggerResponse,
  Webhook,
  WebhookDelivery,
  WebhookDeliveryList,
  WebhookList,
  WebhookPayload,
  WebhookTestPayload,
  OutboundWebhookBody,
  WebhookWithSecret,
} from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createRunEventRepository,
  createUnitOfWork,
  createWebhookDeriveRepository,
  DELIVERY_INSERT_CHUNK,
} from '@relay/db';
import type pg from 'pg';
import { createLogger } from '../../../src/observability/logger.js';
import { createChangeFeedRelay } from '../../../src/services/change-feed-service.js';
import { createWebhookDeriver, WEBHOOK_CONSUMER } from '../../../src/services/webhook-deriver.js';
import { WEBHOOK_ENDPOINT_LIMIT } from '../../../src/services/webhook-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-237 part one, D-339: endpoint management behind RELAY_WEBHOOKS, the signing secret sealed
// under the workspace key and shown once, and delivery rows derived from the change feed.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 5);
const KEK_ID = createLocalKeyWrapper(KEK).currentKekId;
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
const logLines: string[] = [];
let feedPool: pg.Pool;

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: KEK.toString('base64'),
      RELAY_WEBHOOKS: 'true',
    },
    logger: createLogger({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
  });
  await h.seed();
  feedPool = createPool(
    {
      connectionString: h.tdb.url,
      max: 2,
      applicationName: 'relay-api:feed',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await feedPool.end();
  await h.close();
});

function create(body: Record<string, unknown>) {
  return h.app.inject({
    method: 'POST',
    url: '/webhooks',
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
}

async function created(body: Record<string, unknown>): Promise<WebhookWithSecret> {
  const res = await create(body);
  expect(res.statusCode, res.body).toBe(201);
  return WebhookWithSecret.parse(JSON.parse(res.body));
}

/** Opens an endpoint's stored secret the way the worker will. */
async function storedSecret(id: string, version: number): Promise<string> {
  const res = await h.tdb.pool.query<{
    secret_ciphertext: Buffer;
    secret_version: number;
    kek_id: string;
    wrapped_key: Buffer;
    workspace_id: string;
  }>(
    `SELECT e.secret_ciphertext, e.secret_version, k.kek_id, k.wrapped_key, e.workspace_id
       FROM webhook_endpoints e JOIN workspace_keys k USING (workspace_id) WHERE e.id = $1`,
    [id],
  );
  const r = res.rows[0];
  if (r === undefined) throw new Error(`no endpoint ${id}`);
  expect(r.secret_version).toBe(version);
  const dek = await createLocalKeyWrapper(KEK).unwrap(
    r.wrapped_key,
    r.kek_id,
    dataKeyAad(r.workspace_id),
  );
  return open(
    dek,
    r.secret_ciphertext,
    secretAad(r.workspace_id, `webhook:${id}`, version),
  ).toString();
}

async function trigger(workflow: string, input: Record<string, unknown>): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: JSON_AUTH,
    payload: JSON.stringify({ input }),
  });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

const feedRepos = (ex: Parameters<typeof createRepositories>[0]) => ({
  ...createRepositories(ex),
  webhookDerive: createWebhookDeriveRepository(ex),
});

function relay() {
  const db = createDb(feedPool);
  return createChangeFeedRelay<ReturnType<typeof feedRepos>>({
    uow: createUnitOfWork(db, feedRepos),
    events: createRunEventRepository(db),
    consumers: [createWebhookDeriver()],
    pollMs: 20,
    batchSize: 50,
    retention: { olderThanSeconds: 3_600, everyMs: 60_000, batch: 100 },
    log: { warn: () => undefined, error: () => undefined },
  });
}

async function deliveriesOf(id: string, query = ''): Promise<WebhookDelivery[]> {
  const res = await h.app.inject({
    method: 'GET',
    url: `/webhooks/${id}/deliveries${query}`,
    headers: AUTH,
  });
  expect(res.statusCode, res.body).toBe(200);
  return WebhookDeliveryList.parse(JSON.parse(res.body)).deliveries;
}

async function untilDerived(
  r: ReturnType<typeof relay>,
  endpointId: string,
  n: number,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    await r.tick();
    const res = await h.tdb.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM webhook_deliveries WHERE endpoint_id = $1',
      [endpointId],
    );
    if ((res.rows[0]?.n ?? 0) >= n) return;
    if (Date.now() > deadline) throw new Error(`deliveries to ${endpointId} not derived`);
    await sleep(25);
  }
}

/** Ticks until the feed has passed `runId`'s first event, whatever it derived. */
async function untilFeedPasses(r: ReturnType<typeof relay>, runId: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    await r.tick();
    const res = await h.tdb.pool.query<{ passed: boolean }>(
      `SELECT (c.xact_id, c.event_id) >= (e.xact_id, e.id) AS passed
         FROM run_event_cursors c, run_events e
        WHERE c.name = $1 AND e.run_id = $2 AND e.seq = 1`,
      [WEBHOOK_CONSUMER, runId],
    );
    if (res.rows[0]?.passed === true) return;
    if (Date.now() > deadline) throw new Error(`the feed did not pass ${runId}`);
    await sleep(25);
  }
}

describe('/webhooks (production profile, RELAY_WEBHOOKS on)', () => {
  it('REQ-237: create returns the signing secret once, sealed under the workspace key; reads never carry it', async () => {
    const hook = await created({
      url: 'https://hooks.example.com/relay?token=receiver-secret',
      description: 'ops channel',
      event_types: ['run.succeeded', 'run.failed', 'run.succeeded'],
    });
    expect(hook.id).toMatch(/^whk_[0-9a-f]{24}$/);
    expect(hook.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(hook).toMatchObject({
      event_types: ['run.succeeded', 'run.failed'],
      workflow_id: null,
      enabled: true,
      disabled_reason: null,
      secret_version: 1,
    });
    expect(await storedSecret(hook.id, 1)).toBe(hook.secret);
    const raw = await h.tdb.pool.query<{ secret_ciphertext: Buffer }>(
      'SELECT secret_ciphertext FROM webhook_endpoints WHERE id = $1',
      [hook.id],
    );
    expect(raw.rows[0]?.secret_ciphertext.includes(Buffer.from(hook.secret))).toBe(false);

    const list = await h.app.inject({ method: 'GET', url: '/webhooks', headers: AUTH });
    const one = await h.app.inject({ method: 'GET', url: `/webhooks/${hook.id}`, headers: AUTH });
    expect(WebhookList.parse(JSON.parse(list.body)).webhooks.map((w) => w.id)).toContain(hook.id);
    expect(Webhook.parse(JSON.parse(one.body)).id).toBe(hook.id);
    for (const r of [list, one]) expect(r.body).not.toContain(hook.secret);
    expect(logLines.join('\n')).not.toContain(hook.secret);
    expect(logLines.join('\n')).not.toContain('receiver-secret');

    // The audit row names the URL's origin only: its query carries the receiver's token.
    const audit = await h.tdb.pool.query<{ action: string; summary: Record<string, unknown> }>(
      `SELECT action, summary FROM audit_events WHERE target_id = $1 ORDER BY id`,
      [hook.id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'endpoint_created',
        summary: {
          kind: 'standard',
          origin: 'https://hooks.example.com',
          event_types: ['run.succeeded', 'run.failed'],
          workflow_id: null,
          // The workspace's first sealed value made its data key; the audit row says so.
          workspace_key: { change: 'created', after: { kek_id: KEK_ID } },
        },
      },
    ]);
  });

  it('REQ-237: a URL that is not http(s), carries credentials, or an unknown event type is refused with 400', async () => {
    for (const body of [
      { url: 'ftp://example.com/x', event_types: ['run.succeeded'] },
      { url: 'https://user:pass@example.com/x', event_types: ['run.succeeded'] },
      { url: 'https://example.com/x', event_types: ['run.exploded'] },
      { url: 'https://example.com/x', event_types: [] },
      { url: 'https://example.com/x', event_types: ['run.succeeded'], secret: 'mine' },
    ]) {
      const res = await create(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const empty = await h.app.inject({
      method: 'PATCH',
      url: '/webhooks/whk_000000000000000000000000',
      headers: JSON_AUTH,
      payload: '{}',
    });
    expect(empty.statusCode).toBe(400);
  });

  it('REQ-237: update, disable, enable and rotate; rotation seals a new version and the old secret is gone', async () => {
    const hook = await created({ url: 'https://example.com/a', event_types: ['run.succeeded'] });
    const patch = (body: Record<string, unknown>) =>
      h.app.inject({
        method: 'PATCH',
        url: `/webhooks/${hook.id}`,
        headers: JSON_AUTH,
        payload: JSON.stringify(body),
      });
    const off = await patch({ enabled: false, description: 'paused' });
    expect(Webhook.parse(JSON.parse(off.body))).toMatchObject({
      enabled: false,
      disabled_reason: 'manual',
      description: 'paused',
    });
    const on = await patch({ enabled: true, workflow_id: 'wf_expense_approval' });
    expect(Webhook.parse(JSON.parse(on.body))).toMatchObject({
      enabled: true,
      disabled_reason: null,
      workflow_id: 'wf_expense_approval',
    });

    const rotate = await h.app.inject({
      method: 'POST',
      url: `/webhooks/${hook.id}/rotate-secret`,
      headers: AUTH,
    });
    expect(rotate.statusCode, rotate.body).toBe(200);
    const rotated = WebhookWithSecret.parse(JSON.parse(rotate.body));
    expect(rotated.secret_version).toBe(2);
    expect(rotated.secret).not.toBe(hook.secret);
    expect(await storedSecret(hook.id, 2)).toBe(rotated.secret);
    const actions = await h.tdb.pool.query<{ action: string; summary: Record<string, unknown> }>(
      `SELECT action, summary FROM audit_events WHERE target_id = $1 ORDER BY id`,
      [hook.id],
    );
    expect(actions.rows.map((r) => r.action)).toEqual([
      'endpoint_created',
      'endpoint_updated',
      'endpoint_updated',
      'secret_rotated',
    ]);
    expect(actions.rows[1]?.summary).toEqual({
      changed: ['description', 'enabled'],
      enabled: false,
    });
    expect(JSON.stringify(actions.rows)).not.toContain(rotated.secret);
  });

  it('REQ-237: an unknown endpoint or delivery answers 404, and delete removes the endpoint with its deliveries', async () => {
    const missing = 'whk_ffffffffffffffffffffffff';
    for (const [method, url] of [
      ['GET', `/webhooks/${missing}`],
      ['DELETE', `/webhooks/${missing}`],
      ['POST', `/webhooks/${missing}/rotate-secret`],
      ['GET', `/webhooks/${missing}/deliveries`],
      ['POST', `/webhooks/${missing}/deliveries/msg_ffffffffffffffffffffffff/redeliver`],
    ] as const) {
      const res = await h.app.inject({ method, url, headers: AUTH });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(errorOf(res.body).code).toBe('not_found');
    }
    const bad = await h.app.inject({ method: 'GET', url: '/webhooks/nope', headers: AUTH });
    expect(bad.statusCode).toBe(400);

    const hook = await created({ url: 'https://example.com/d', event_types: ['run.queued'] });
    const del = await h.app.inject({
      method: 'DELETE',
      url: `/webhooks/${hook.id}`,
      headers: AUTH,
    });
    expect(del.statusCode).toBe(204);
    const gone = await h.app.inject({ method: 'GET', url: `/webhooks/${hook.id}`, headers: AUTH });
    expect(gone.statusCode).toBe(404);
  });

  it('REQ-237: the relay derives one delivery per matching endpoint and event, once, and redeliver puts it back to pending', async () => {
    const r = relay();
    // The first pass makes the webhook cursor at the head: an endpoint sees only what follows.
    await r.tick();
    const all = await created({ url: 'https://example.com/all', event_types: ['run.queued'] });
    const expenseOnly = await created({
      url: 'https://example.com/expense',
      event_types: ['run.queued', 'run.running'],
      workflow_id: 'wf_expense_approval',
    });
    const paused = await created({ url: 'https://example.com/off', event_types: ['run.queued'] });
    await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/${paused.id}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ enabled: false }),
    });
    const expense = await trigger('wf_expense_approval', {
      employee_email: 'dev1@example.com',
      amount_usd: 250,
    });
    const slow = await trigger('wf_slow_fulfillment', { order_id: 'ord_wh' });
    // The feed's watermark waits for older transactions anywhere in the cluster (D-335), so a
    // busy test server can need a few passes.
    await untilDerived(r, all.id, 2);
    // A second pass, and a second relay, find nothing new to derive.
    await r.tick();
    await relay().tick();

    const toAll = await deliveriesOf(all.id);
    expect(toAll).toHaveLength(2);
    expect(toAll.every((d) => d.event_type === 'run.queued' && d.state === 'pending')).toBe(true);
    const toExpense = await deliveriesOf(expenseOnly.id);
    expect(toExpense).toHaveLength(1);
    expect(await deliveriesOf(paused.id)).toEqual([]);

    const payload = await h.tdb.pool.query<{ payload: unknown; event_id: string }>(
      'SELECT payload, event_id FROM webhook_deliveries WHERE id = $1',
      [toExpense[0]?.id],
    );
    const body = WebhookPayload.parse(payload.rows[0]?.payload);
    expect(body).toMatchObject({
      type: 'run.queued',
      data: { run_id: expense, workspace_id: 'ws_default', event_id: payload.rows[0]?.event_id },
    });
    expect(toAll.map((d) => d.event_id)).toContain(payload.rows[0]?.event_id);
    const runs = await h.tdb.pool.query<{ run_id: string }>(
      `SELECT payload->'data'->>'run_id' AS run_id FROM webhook_deliveries
        WHERE endpoint_id = $1 ORDER BY run_id`,
      [all.id],
    );
    expect(runs.rows.map((x) => x.run_id)).toEqual([expense, slow].sort());
    const cursor = await h.tdb.pool.query('SELECT 1 FROM run_event_cursors WHERE name = $1', [
      WEBHOOK_CONSUMER,
    ]);
    expect(cursor.rowCount).toBe(1);

    // A delivery that gave up comes back as pending, due now, with its attempts reset.
    const id = toExpense[0]?.id ?? '';
    await h.tdb.pool.query(
      `UPDATE webhook_deliveries SET state = 'dead', attempts = 9, last_error = 'gave up' WHERE id = $1`,
      [id],
    );
    expect(await deliveriesOf(expenseOnly.id, '?state=dead')).toHaveLength(1);
    const redo = await h.app.inject({
      method: 'POST',
      url: `/webhooks/${expenseOnly.id}/deliveries/${id}/redeliver`,
      headers: AUTH,
    });
    expect(redo.statusCode, redo.body).toBe(200);
    expect(WebhookDelivery.parse(JSON.parse(redo.body))).toMatchObject({
      id,
      state: 'pending',
      attempts: 0,
    });
    // Another endpoint's delivery is not this endpoint's to redeliver.
    const cross = await h.app.inject({
      method: 'POST',
      url: `/webhooks/${all.id}/deliveries/${id}/redeliver`,
      headers: AUTH,
    });
    expect(cross.statusCode).toBe(404);
  });
  it('REQ-237: an endpoint created while the relay lags gets nothing from before it, and a workflow filter leaves other workflows out', async () => {
    const r = relay();
    await r.tick();
    const early = await trigger('wf_expense_approval', {
      employee_email: 'dev1@example.com',
      amount_usd: 100,
    });
    const late = await created({
      url: 'https://example.com/late',
      event_types: ['run.queued'],
      workflow_id: 'wf_expense_approval',
    });
    const after = await trigger('wf_expense_approval', {
      employee_email: 'dev1@example.com',
      amount_usd: 120,
    });
    const other = await trigger('wf_slow_fulfillment', { order_id: 'ord_late' });
    // The relay first sees all three runs now, after the endpoint exists.
    await untilDerived(r, late.id, 1);
    await untilFeedPasses(r, other);
    const runs = await h.tdb.pool.query<{ run_id: string }>(
      `SELECT payload->'data'->>'run_id' AS run_id FROM webhook_deliveries WHERE endpoint_id = $1`,
      [late.id],
    );
    expect(runs.rows.map((x) => x.run_id)).toEqual([after]);
    expect(early).not.toBe(after);
  });

  it('REQ-237: enabling an auto-disabled endpoint clears the failure streak; disabling by hand records manual', async () => {
    const hook = await created({ url: 'https://example.com/f', event_types: ['run.failed'] });
    await h.tdb.pool.query(
      `UPDATE webhook_endpoints SET disabled_at = now(), disabled_reason = 'failing',
              failing_since = now() - interval '6 days' WHERE id = $1`,
      [hook.id],
    );
    const failing = Webhook.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: `/webhooks/${hook.id}`, headers: AUTH })).body,
      ),
    );
    expect(failing).toMatchObject({ enabled: false, disabled_reason: 'failing' });
    expect(failing.failing_since).not.toBeNull();
    const patch = (body: Record<string, unknown>) =>
      h.app.inject({
        method: 'PATCH',
        url: `/webhooks/${hook.id}`,
        headers: JSON_AUTH,
        payload: JSON.stringify(body),
      });
    // A delivery the auto-disable parked waits with no due time until the endpoint is enabled.
    const parked = 'msg_0000000000000000000000cd';
    await h.tdb.pool.query(
      `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_id, event_type, payload,
                                       next_attempt_at)
       VALUES ($1, 'ws_default', $2, '8-8', 'run.failed', '{}', 'infinity')`,
      [parked, hook.id],
    );
    expect((await deliveriesOf(hook.id))[0]).toMatchObject({ id: parked, next_attempt_at: null });
    expect(Webhook.parse(JSON.parse((await patch({ enabled: true })).body))).toMatchObject({
      enabled: true,
      disabled_reason: null,
      failing_since: null,
    });
    expect((await deliveriesOf(hook.id))[0]?.next_attempt_at).not.toBeNull();
    await h.tdb.pool.query(
      `UPDATE webhook_endpoints SET disabled_at = now(), disabled_reason = 'failing' WHERE id = $1`,
      [hook.id],
    );
    expect(Webhook.parse(JSON.parse((await patch({ enabled: false })).body))).toMatchObject({
      enabled: false,
      disabled_reason: 'manual',
    });
    expect((await deliveriesOf(hook.id))[0]?.next_attempt_at).toBeNull();
  });

  it('REQ-237: a workflow filter must name a workflow of the workspace', async () => {
    const res = await create({
      url: 'https://example.com/x',
      event_types: ['run.failed'],
      workflow_id: 'wf_does_not_exist',
    });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res.body).code).toBe('not_found');
    const hook = await created({ url: 'https://example.com/y', event_types: ['run.failed'] });
    const patch = await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/${hook.id}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ workflow_id: 'wf_does_not_exist' }),
    });
    expect(patch.statusCode).toBe(404);
  });

  it('REQ-237: redeliver of a delivery a worker is sending now answers 409 and leaves the lease alone', async () => {
    const hook = await created({ url: 'https://example.com/lease', event_types: ['run.failed'] });
    const id = 'msg_0000000000000000000000ab';
    await h.tdb.pool.query(
      `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_id, event_type, payload,
                                       lease_owner, lease_expires_at)
       VALUES ($1, 'ws_default', $2, '9-9', 'run.failed', '{}', 'worker-x', now() + interval '1 minute')`,
      [id, hook.id],
    );
    const res = await h.app.inject({
      method: 'POST',
      url: `/webhooks/${hook.id}/deliveries/${id}/redeliver`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('delivery_in_flight');
    const lease = await h.tdb.pool.query<{ lease_owner: string | null }>(
      'SELECT lease_owner FROM webhook_deliveries WHERE id = $1',
      [id],
    );
    expect(lease.rows[0]?.lease_owner).toBe('worker-x');
  });

  it('REQ-237: a derive batch larger than one insert goes in chunks, so many endpoints never stall the feed', async () => {
    const hook = await created({ url: 'https://example.com/bulk', event_types: ['run.failed'] });
    const total = DELIVERY_INSERT_CHUNK * 2 + 500;
    const rows = Array.from({ length: total }, (_, i) => ({
      id: `msg_${(0xb000000 + i).toString(16).padStart(24, '0')}`,
      endpointId: hook.id,
      eventId: `7-${String(i + 1)}`,
      eventType: 'run.failed',
      payload: { i },
    }));
    const uow = createUnitOfWork(h.db, (ex) => ({ derive: createWebhookDeriveRepository(ex) }));
    const { n } = await uow.transaction(async ({ derive }) => ({
      ok: true,
      n: await derive.insert('ws_default', rows),
    }));
    expect(n).toBe(total);
    // The same batch again (a retried pass) adds nothing.
    const again = await uow.transaction(async ({ derive }) => ({
      ok: true,
      n: await derive.insert('ws_default', rows),
    }));
    expect(again.n).toBe(0);
    await h.app.inject({ method: 'DELETE', url: `/webhooks/${hook.id}`, headers: AUTH });
  });

  it('REQ-467: derives approval and terminal transitions only after commit', async () => {
    const r = relay();
    await r.initializeCursor(WEBHOOK_CONSUMER);
    const hook = await created({
      url: 'https://example.com/lifecycle',
      event_types: ['run.waiting_approval', 'run.succeeded', 'run.failed', 'run.cancelled'],
      workflow_id: 'wf_slow_fulfillment',
    });
    const succeeded = await trigger('wf_slow_fulfillment', { order_id: 'ord_success' });
    const failed = await trigger('wf_slow_fulfillment', { order_id: 'ord_failed' });
    const cancelled = await trigger('wf_slow_fulfillment', { order_id: 'ord_cancelled' });

    const writer = await h.tdb.pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("UPDATE runs SET status = 'failed', finished_at = now() WHERE id = $1", [
        succeeded,
      ]);
      await r.tick();
      expect(await deliveriesOf(hook.id)).toEqual([]);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }

    await h.tdb.pool.query("UPDATE runs SET status = 'waiting_approval' WHERE id = $1", [
      succeeded,
    ]);
    await h.tdb.pool.query(
      `UPDATE runs SET finished_at = now(), status = CASE id
         WHEN $1 THEN 'succeeded' WHEN $2 THEN 'failed' ELSE 'cancelled' END
       WHERE id IN ($1, $2, $3)`,
      [succeeded, failed, cancelled],
    );
    await untilDerived(r, hook.id, 4);
    const deliveries = await deliveriesOf(hook.id);
    expect(deliveries).toHaveLength(4);
    expect(new Set(deliveries.map((d) => d.id)).size).toBe(4);
    const bodies = await h.tdb.pool.query<{ payload: unknown }>(
      'SELECT payload FROM webhook_deliveries WHERE endpoint_id = $1',
      [hook.id],
    );
    expect(
      bodies.rows.map(({ payload }) => {
        const { type, data } = WebhookPayload.parse(payload);
        return [type, data.run_id];
      }),
    ).toEqual(
      expect.arrayContaining([
        ['run.waiting_approval', succeeded],
        ['run.succeeded', succeeded],
        ['run.failed', failed],
        ['run.cancelled', cancelled],
      ]),
    );
    await relay().tick();
    expect(await deliveriesOf(hook.id)).toEqual(deliveries);
    const removed = await h.app.inject({
      method: 'DELETE',
      url: `/webhooks/${hook.id}`,
      headers: AUTH,
    });
    expect(removed.statusCode).toBe(204);
  });

  it('REQ-440: a slack or teams channel needs https, reads show only its origin, and the kind is audited', async () => {
    const plainHttp = await create({
      kind: 'slack',
      url: 'http://hooks.slack.com/services/T/B/x',
      event_types: ['run.failed'],
    });
    expect(plainHttp.statusCode).toBe(400);
    const slack = await created({
      kind: 'slack',
      url: 'https://hooks.slack.com/services/T000/B000/secret-token',
      event_types: ['run.failed', 'run.waiting_approval'],
    });
    expect(slack).toMatchObject({ kind: 'slack', url: 'https://hooks.slack.com/…' });
    const read = Webhook.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: `/webhooks/${slack.id}`, headers: AUTH })).body,
      ),
    );
    expect(read.url).toBe('https://hooks.slack.com/…');
    expect(JSON.stringify(read)).not.toContain('secret-token');
    const downgrade = await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/${slack.id}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ url: 'http://hooks.slack.com/services/T/B/y' }),
    });
    expect(downgrade.statusCode).toBe(400);
    // Saving the read-back form must not overwrite the real URL, in either spelling.
    for (const url of [
      read.url,
      'https://hooks.slack.com/%E2%80%A6',
      'https://hooks.slack.com/%e2%80%a6',
      'https://hooks.slack.com/%E2%80%A6/',
    ]) {
      const masked = await h.app.inject({
        method: 'PATCH',
        url: `/webhooks/${slack.id}`,
        headers: JSON_AUTH,
        payload: JSON.stringify({ url, description: 'renamed' }),
      });
      expect(masked.statusCode).toBe(400);
      expect(errorOf(masked.body).code).toBe('invalid_request');
    }
    expect((await create({ url: read.url, event_types: ['run.failed'] })).statusCode).toBe(400);
    // An unknown endpoint is a 404 whatever the body says.
    const missing = await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/whk_${'f'.repeat(24)}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ url: read.url }),
    });
    expect(missing.statusCode).toBe(404);
    const stored = await h.tdb.pool.query<{ kind: string; url: string }>(
      'SELECT kind, url FROM webhook_endpoints WHERE id = $1',
      [slack.id],
    );
    expect(stored.rows).toEqual([
      { kind: 'slack', url: 'https://hooks.slack.com/services/T000/B000/secret-token' },
    ]);
    const audit = await h.tdb.pool.query<{ summary: Record<string, unknown> }>(
      `SELECT summary FROM audit_events WHERE target_id = $1 AND action = 'endpoint_created'`,
      [slack.id],
    );
    expect(audit.rows[0]?.summary).toMatchObject({
      kind: 'slack',
      origin: 'https://hooks.slack.com',
    });
    // An endpoint created with no kind given stays standard.
    const standard = await created({ url: 'https://example.com/std', event_types: ['run.failed'] });
    expect(standard).toMatchObject({ kind: 'standard', url: 'https://example.com/std' });
    for (const id of [slack.id, standard.id]) {
      await h.app.inject({ method: 'DELETE', url: `/webhooks/${id}`, headers: AUTH });
    }
  });

  it('REQ-462: a teams_bot endpoint needs RELAY_TEAMS_APPROVALS', async () => {
    const res = await create({
      kind: 'teams_bot',
      url: 'https://smba.trafficmanager.net/emea/v3/conversations/19%3Ax/activities',
      event_types: ['run.waiting_approval'],
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).message).toMatch(/RELAY_TEAMS_APPROVALS/);
  });

  it('REQ-463: an email channel takes one mailto: address, reads it back, and audits only its domain', async () => {
    for (const body of [
      { kind: 'email', url: 'https://example.com/hook', event_types: ['run.failed'] },
      { kind: 'email', url: 'mailto:a@example.com,b@example.com', event_types: ['run.failed'] },
      { kind: 'email', url: 'mailto:Ops <ops@example.com>', event_types: ['run.failed'] },
      { url: 'mailto:ops@example.com', event_types: ['run.failed'] },
      { kind: 'slack', url: 'mailto:ops@example.com', event_types: ['run.failed'] },
    ]) {
      expect((await create(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const email = await created({
      kind: 'email',
      url: 'mailto:ops@example.com',
      event_types: ['run.failed', 'run.waiting_approval'],
    });
    expect(email).toMatchObject({ kind: 'email', url: 'mailto:ops@example.com' });
    const patch = (id: string, url: string) =>
      h.app.inject({
        method: 'PATCH',
        url: `/webhooks/${id}`,
        headers: JSON_AUTH,
        payload: JSON.stringify({ url }),
      });
    expect((await patch(email.id, 'https://example.com/hook')).statusCode).toBe(400);
    const moved = await patch(email.id, 'mailto:oncall@example.org');
    expect(moved.statusCode, moved.body).toBe(200);
    const standard = await created({ url: 'https://example.com/std', event_types: ['run.failed'] });
    expect((await patch(standard.id, 'mailto:ops@example.com')).statusCode).toBe(400);
    const audit = await h.tdb.pool.query<{ action: string; summary: Record<string, unknown> }>(
      `SELECT action, summary FROM audit_events WHERE target_id = $1 ORDER BY occurred_at, id`,
      [email.id],
    );
    expect(audit.rows.map((r) => [r.action, r.summary['origin']])).toEqual([
      ['endpoint_created', 'mailto:@example.com'],
      ['endpoint_updated', 'mailto:@example.org'],
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain('ops@');
    // A redelivery is counted, so the worker sends it under a new key.
    const msg = `msg_${'e'.repeat(24)}`;
    await h.tdb.pool.query(
      `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_id, event_type, payload, state)
       VALUES ($1, 'ws_default', $2, '1-1', 'run.failed', '{}', 'succeeded')`,
      [msg, email.id],
    );
    for (let i = 0; i < 2; i += 1) {
      const again = await h.app.inject({
        method: 'POST',
        url: `/webhooks/${email.id}/deliveries/${msg}/redeliver`,
        headers: AUTH,
      });
      expect(again.statusCode, again.body).toBeLessThan(300);
    }
    const counted = await h.tdb.pool.query(
      'SELECT redeliveries FROM webhook_deliveries WHERE id = $1',
      [msg],
    );
    expect(counted.rows).toEqual([{ redeliveries: 2 }]);
    for (const id of [email.id, standard.id]) {
      await h.app.inject({ method: 'DELETE', url: `/webhooks/${id}`, headers: AUTH });
    }
  });

  it('REQ-440: test send queues a notification.test delivery the worker sends, audited; a disabled endpoint is refused', async () => {
    const teams = await created({
      kind: 'teams',
      url: 'https://example.webhook.office.com/workflows/abc',
      event_types: ['run.failed'],
    });
    const test = () =>
      h.app.inject({ method: 'POST', url: `/webhooks/${teams.id}/test`, headers: AUTH });
    const queued = await test();
    expect(queued.statusCode, queued.body).toBe(202);
    const delivery = WebhookDelivery.parse(JSON.parse(queued.body));
    expect(delivery).toMatchObject({
      event_type: 'notification.test',
      state: 'pending',
      attempts: 0,
    });
    expect(delivery.event_id).toMatch(/^0-\d{19}$/);
    // Two quick tests are two deliveries.
    expect((await test()).statusCode).toBe(202);
    expect(await deliveriesOf(teams.id)).toHaveLength(2);
    const payload = await h.tdb.pool.query<{ payload: unknown }>(
      'SELECT payload FROM webhook_deliveries WHERE id = $1',
      [delivery.id],
    );
    // A receiver validating against the published body type accepts the test too.
    expect(OutboundWebhookBody.safeParse(payload.rows[0]?.payload).success).toBe(true);
    expect(WebhookTestPayload.parse(payload.rows[0]?.payload)).toMatchObject({
      type: 'notification.test',
      data: { webhook_id: teams.id },
    });
    const audit = await h.tdb.pool.query<{ summary: Record<string, unknown> }>(
      `SELECT summary FROM audit_events WHERE target_id = $1 AND action = 'test_queued' ORDER BY id`,
      [teams.id],
    );
    expect(audit.rows[0]?.summary).toEqual({ delivery_id: delivery.id, kind: 'teams' });

    await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/${teams.id}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ enabled: false }),
    });
    const refused = await test();
    expect(refused.statusCode).toBe(400);
    expect(errorOf(refused.body).message).toContain('disabled');
    const missing = await h.app.inject({
      method: 'POST',
      url: `/webhooks/whk_${'f'.repeat(24)}/test`,
      headers: AUTH,
    });
    expect(missing.statusCode).toBe(404);
    await h.app.inject({ method: 'DELETE', url: `/webhooks/${teams.id}`, headers: AUTH });
  });

  it('REQ-237: a workspace has at most 20 endpoints; the 21st is refused with 409', async () => {
    const have = WebhookList.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/webhooks', headers: AUTH })).body),
    ).webhooks.length;
    for (let i = have; i < WEBHOOK_ENDPOINT_LIMIT; i += 1) {
      await created({ url: `https://example.com/n${String(i)}`, event_types: ['run.failed'] });
    }
    const res = await create({ url: 'https://example.com/over', event_types: ['run.failed'] });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('webhook_limit_reached');
  });
});

describe('/webhooks under graded', () => {
  it('REQ-237: the routes are not registered, so the graded API is unchanged', async () => {
    const g = await startApi({ database: h.tdb });
    const res = await g.app.inject({ method: 'GET', url: '/webhooks', headers: AUTH });
    await g.close();
    expect(res.statusCode).toBe(404);
  });
});
