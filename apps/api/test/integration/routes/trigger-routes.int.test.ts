import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { pino } from 'pino';
import { createRepositories, createUnitOfWork } from '@relay/db';
import { BODY_LIMIT_BYTES } from '../../../src/app.js';
import { createTriggerService } from '../../../src/services/trigger-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const EXPENSE = 'wf_expense_approval';
const SECRET = 'whsec_expense_774';
const BODY = { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Ticket' };
const JSON_TYPE = { 'content-type': 'application/json' };

const hook = (id: string, headers: Record<string, string>, payload: unknown = BODY) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    headers: { ...JSON_TYPE, ...headers },
    payload: JSON.stringify(payload),
  });
const manual = (id: string, payload: unknown) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/trigger`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify(payload),
  });
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

async function runRow(runId: string) {
  return h.db
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.run_id', 'runs.id')
    .select([
      'runs.status',
      'runs.trigger_type',
      'runs.input',
      'runs.definition_snapshot',
      'runs.current_node_id',
      'runs.trace_id',
      'jobs.state',
    ])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow();
}

describe('webhook trigger', () => {
  it('REQ-005: the right secret queues a run whose input is the body, with its ready job', async () => {
    const res = await hook(EXPENSE, { 'x-relay-secret': SECRET });
    expect(res.statusCode).toBe(202);
    const body = TriggerResponse.parse(JSON.parse(res.body));
    expect(body.status).toBe('queued');
    expect(body.run_id).toMatch(/^run_[0-9a-f-]{36}$/);
    const row = await runRow(body.run_id);
    expect(row).toMatchObject({
      status: 'queued',
      trigger_type: 'webhook',
      input: BODY,
      current_node_id: 'is_large',
      state: 'ready',
    });
    expect(row.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('REQ-004: the run keeps the definition it was triggered with, through an edit and republish', async () => {
    const def = {
      id: 'wf_snap',
      name: 'Snapshot',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'v1' },
          next: null,
        },
      ],
    };
    const send = (method: 'POST' | 'PUT', url: string, payload?: unknown) =>
      h.app.inject({
        method,
        url,
        headers: { ...AUTH, ...JSON_TYPE },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
    await send('POST', '/workflows', def);
    await send('POST', '/workflows/wf_snap/publish');
    const { run_id } = TriggerResponse.parse(
      JSON.parse((await manual('wf_snap', { input: {} })).body),
    );
    const edited = {
      ...def,
      nodes: [{ ...def.nodes[0], params: { channel: 'chat', to: '#x', message: 'v2' } }],
    };
    expect((await send('PUT', '/workflows/wf_snap', edited)).statusCode).toBe(200);
    expect((await send('POST', '/workflows/wf_snap/publish')).statusCode).toBe(200);
    expect((await runRow(run_id)).definition_snapshot).toEqual(def);
  });

  it('REQ-005: a failed job insert leaves no run behind (one transaction)', async () => {
    const uow = createUnitOfWork(h.db, (trx) => {
      const repos = createRepositories(trx);
      return {
        ...repos,
        jobs: {
          ...repos.jobs,
          enqueue: () => Promise.reject(new Error('job insert failed')),
        },
      };
    });
    const ids: string[] = [];
    const svc = createTriggerService({
      uow,
      runId: () => {
        const id = `run_atomic_${String(ids.length)}`;
        ids.push(id);
        return id;
      },
    });
    await expect(svc.webhook(EXPENSE, SECRET, BODY, pino({ level: 'silent' }))).rejects.toThrow(
      'job insert failed',
    );
    const rows = await h.db.selectFrom('runs').select('id').where('id', 'in', ids).execute();
    expect(ids).toHaveLength(1);
    expect(rows).toEqual([]);
  });

  it('REQ-005: a repeated X-Relay-Secret header never matches', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: `/hooks/${EXPENSE}`,
      headers: { ...JSON_TYPE, 'x-relay-secret': [SECRET, SECRET] },
      payload: JSON.stringify(BODY),
    });
    expect(res.statusCode).toBe(403);
  });

  it('REQ-071: a webhook body over 1 MiB is 413 and makes no run', async () => {
    const count = async () =>
      (await h.db.selectFrom('runs').select(h.db.fn.countAll().as('n')).executeTakeFirstOrThrow())
        .n;
    const before = await count();
    const res = await hook(
      EXPENSE,
      { 'x-relay-secret': SECRET },
      { pad: 'x'.repeat(BODY_LIMIT_BYTES) },
    );
    expect(res.statusCode).toBe(413);
    expect(errorOf(res.body).code).toBe('payload_too_large');
    expect(await count()).toBe(before);
  });

  it('REQ-005: the same POST twice makes two runs', async () => {
    const a = await hook(EXPENSE, { 'x-relay-secret': SECRET });
    const b = await hook(EXPENSE, { 'x-relay-secret': SECRET });
    const ids = [a, b].map((r) => TriggerResponse.parse(JSON.parse(r.body)).run_id);
    expect(new Set(ids).size).toBe(2);
  });

  it('REQ-005, REQ-045: a missing secret is 401, a wrong one 403, and neither echoes a secret', async () => {
    const before = await h.db
      .selectFrom('runs')
      .select(h.db.fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    const missing = await hook(EXPENSE, {});
    expect(missing.statusCode).toBe(401);
    expect(errorOf(missing.body).code).toBe('webhook_secret_missing');
    const empty = await hook(EXPENSE, { 'x-relay-secret': '' });
    expect(errorOf(empty.body).code).toBe('webhook_secret_missing');
    for (const wrong of [
      'whsec_wrong_000',
      `${SECRET}x`,
      SECRET.slice(0, -1),
      SECRET.toUpperCase(),
    ]) {
      const res = await hook(EXPENSE, { 'x-relay-secret': wrong });
      expect(res.statusCode).toBe(403);
      expect(errorOf(res.body).code).toBe('webhook_secret_invalid');
      expect(res.body).not.toContain(wrong);
      expect(res.body).not.toContain(SECRET);
    }
    // The other webhook seed's secret doesn't open this one.
    const other = await hook(EXPENSE, { 'x-relay-secret': 'whsec_triage_501' });
    expect(other.statusCode).toBe(403);
    const after = await h.db
      .selectFrom('runs')
      .select(h.db.fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    expect(after.n).toBe(before.n);
  });

  it('REQ-025: the hook needs no Bearer token and a wrong one does not matter', async () => {
    const res = await hook(EXPENSE, { 'x-relay-secret': SECRET, authorization: 'Bearer wrong' });
    expect(res.statusCode).toBe(202);
  });

  it('REQ-024: an unknown workflow and a manual one have no webhook (404)', async () => {
    for (const id of ['wf_nope', 'wf_runaway']) {
      const res = await hook(id, { 'x-relay-secret': SECRET });
      expect(res.statusCode).toBe(404);
      expect(errorOf(res.body)).toEqual({
        code: 'not_found',
        message: `No webhook for workflow ${id}`,
      });
    }
  });

  it('REQ-002: a draft is 409 workflow_not_published, but only after the secret checks out', async () => {
    const def = {
      id: 'wf_hook_draft',
      name: 'Hook draft',
      trigger: { type: 'webhook', secret: 'whsec_draft_1' },
      entry: 'hello',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'hi' },
          next: null,
        },
      ],
    };
    const created = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify(def),
    });
    expect(created.statusCode).toBe(201);
    const wrong = await hook('wf_hook_draft', { 'x-relay-secret': 'whsec_nope' });
    expect(wrong.statusCode).toBe(403);
    const right = await hook('wf_hook_draft', { 'x-relay-secret': 'whsec_draft_1' });
    expect(right.statusCode).toBe(409);
    expect(errorOf(right.body).code).toBe('workflow_not_published');
  });

  it('REQ-071: the body must be a JSON object', async () => {
    for (const payload of [[1, 2], 'text', 3]) {
      const res = await hook(EXPENSE, { 'x-relay-secret': SECRET }, payload);
      expect(res.statusCode).toBe(400);
      expect(errorOf(res.body).code).toBe('invalid_request');
    }
    const proto = await h.app.inject({
      method: 'POST',
      url: `/hooks/${EXPENSE}`,
      headers: { ...JSON_TYPE, 'x-relay-secret': SECRET },
      payload: '{"__proto__":{"x":1}}',
    });
    expect(proto.statusCode).toBe(400);
  });
});

describe('manual trigger', () => {
  it('REQ-006: queues a run with the input as trigger body and returns 202 at once', async () => {
    const input = { order_id: 'ord_1', nested: { a: [1] } };
    const res = await manual('wf_slow_fulfillment', { input });
    expect(res.statusCode).toBe(202);
    const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
    expect(await runRow(run_id)).toMatchObject({
      status: 'queued',
      trigger_type: 'manual',
      input,
      state: 'ready',
    });
  });

  it('REQ-006: a webhook workflow can be triggered by hand with the token', async () => {
    const res = await manual(EXPENSE, { input: BODY });
    expect(res.statusCode).toBe(202);
  });

  it('REQ-025: needs the token', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_runaway/trigger',
      headers: JSON_TYPE,
      payload: JSON.stringify({ input: {} }),
    });
    expect(res.statusCode).toBe(401);
  });

  it('REQ-024, REQ-071: unknown is 404, a strict body is enforced', async () => {
    const missing = await manual('wf_nope', { input: {} });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
    for (const payload of [{}, { input: [] }, { input: {}, extra: 1 }]) {
      const res = await manual('wf_runaway', payload);
      expect(res.statusCode).toBe(400);
    }
  });

  it('REQ-002: a published workflow edited back to draft can no longer be triggered', async () => {
    const def = {
      id: 'wf_manual_edit',
      name: 'Manual edit',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'hi' },
          next: null,
        },
      ],
    };
    const send = (method: 'POST' | 'PUT', url: string, payload?: unknown) =>
      h.app.inject({
        method,
        url,
        headers: { ...AUTH, ...JSON_TYPE },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
    expect((await send('POST', '/workflows', def)).statusCode).toBe(201);
    expect((await send('POST', '/workflows/wf_manual_edit/publish')).statusCode).toBe(200);
    expect((await manual('wf_manual_edit', { input: {} })).statusCode).toBe(202);
    expect(
      (await send('PUT', '/workflows/wf_manual_edit', { ...def, name: 'Edited' })).statusCode,
    ).toBe(200);
    const res = await manual('wf_manual_edit', { input: {} });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('workflow_not_published');
  });
});
