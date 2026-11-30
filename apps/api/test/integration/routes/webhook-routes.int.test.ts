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
  WebhookWithSecret,
} from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createRunEventRepository,
  createUnitOfWork,
  createWebhookDeriveRepository,
} from '@relay/db';
import type pg from 'pg';
import { createLogger } from '../../../src/observability/logger.js';
import { createChangeFeedRelay } from '../../../src/services/change-feed-service.js';
import { createWebhookDeriver, WEBHOOK_CONSUMER } from '../../../src/services/webhook-deriver.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-237 part one, D-339: endpoint management behind RELAY_WEBHOOKS, the signing secret sealed
// under the workspace key and shown once, and delivery rows derived from the change feed.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 5);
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

function relay() {
  const db = createDb(feedPool);
  return createChangeFeedRelay({
    uow: createUnitOfWork(db, (ex) => ({
      ...createRepositories(ex),
      webhookDerive: createWebhookDeriveRepository(ex),
    })),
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
          origin: 'https://hooks.example.com',
          event_types: ['run.succeeded', 'run.failed'],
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
});

describe('/webhooks under graded', () => {
  it('REQ-237: the routes are not registered, so the graded API is unchanged', async () => {
    const g = await startApi({ database: h.tdb });
    const res = await g.app.inject({ method: 'GET', url: '/webhooks', headers: AUTH });
    await g.close();
    expect(res.statusCode).toBe(404);
  });
});
