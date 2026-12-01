import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BulkAction, BulkActionCreated, ErrorBody, TriggerResponse } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_BULK_MAX_RUNS: '5',
        RELAY_BULK_RATE_PER_SECOND: '2',
      },
    }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const send = (h: ApiHarness, method: 'POST' | 'GET', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: method === 'GET' ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function published(id: string): Promise<void> {
  const def = {
    id,
    name: `Bulk ${id}`,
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
  expect((await send(prod, 'POST', '/workflows', def)).statusCode).toBe(201);
  expect((await send(prod, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

/** A manual run of `id`; `failed` marks it finished as a worker would leave it. */
async function runOf(id: string, status: 'queued' | 'failed' = 'queued'): Promise<string> {
  const res = await send(prod, 'POST', `/workflows/${id}/trigger`, { input: { n: 1 } });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  if (status === 'failed') {
    await sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = ${runId}`.execute(
      prod.db,
    );
    await sql`UPDATE jobs SET state = 'done' WHERE run_id = ${runId}`.execute(prod.db);
  }
  return runId;
}

async function status(runId: string): Promise<string | undefined> {
  const r = await sql<{
    status: string;
  }>`SELECT status FROM runs WHERE id = ${runId}`.execute(prod.db);
  return r.rows[0]?.status;
}

async function progress(id: string): Promise<BulkAction> {
  const res = await send(prod, 'GET', `/bulk-actions/${id}`);
  expect(res.statusCode, res.body).toBe(200);
  return BulkAction.parse(JSON.parse(res.body));
}

/** Ticks the processor until the action ends; each tick works at most the rate cap. */
async function drain(id: string): Promise<BulkAction> {
  const processor = prod.bulkProcessor;
  if (processor === undefined) throw new Error('no bulk processor under production');
  for (let i = 0; i < 20; i += 1) {
    const worked = await processor.tick();
    expect(worked).toBeLessThanOrEqual(2);
    const now = await progress(id);
    if (now.status === 'done' || now.status === 'stopped') return now;
  }
  throw new Error('bulk action did not finish');
}

const create = (kind: 'cancel' | 'rerun', body: Record<string, unknown>) =>
  send(prod, 'POST', `/bulk-actions/${kind}`, { confirm: true, ...body });

async function created(kind: 'cancel' | 'rerun', body: Record<string, unknown>): Promise<string> {
  const res = await create(kind, body);
  expect(res.statusCode, res.body).toBe(202);
  return BulkActionCreated.parse(JSON.parse(res.body)).bulk_action_id;
}

describe('bulk cancel and re-run by filter (REQ-232)', () => {
  it('REQ-232: bulk cancel ends every live run the filter matches, in the background, under the rate cap', async () => {
    await published('wf_bulk_cancel');
    const live = [await runOf('wf_bulk_cancel'), await runOf('wf_bulk_cancel')];
    const live3 = await runOf('wf_bulk_cancel');
    const done = await runOf('wf_bulk_cancel', 'failed');
    const res = await create('cancel', { filter: { workflowId: 'wf_bulk_cancel' } });
    expect(res.statusCode, res.body).toBe(202);
    const body = BulkActionCreated.parse(JSON.parse(res.body));
    // Only live runs are taken: the failed one is not part of the set.
    expect(body).toMatchObject({ action: 'cancel', status: 'queued', total: 3 });
    // Asynchronous: nothing is cancelled until the processor works it.
    expect(await status(live3)).toBe('queued');

    const end = await drain(body.bulk_action_id);
    expect(end).toMatchObject({
      status: 'done',
      total: 3,
      counts: { pending: 0, done: 3, skipped: 0, failed: 0 },
      filter: { workflowId: 'wf_bulk_cancel' },
      version: null,
    });
    expect(end.finished_at).not.toBeNull();
    for (const id of [...live, live3]) expect(await status(id)).toBe('cancelled');
    expect(await status(done)).toBe('failed');

    // One parent audit row, then one per run naming the bulk action, as the requester.
    const audit = await sql<{
      action: string;
      target_id: string;
      actor_type: string;
      summary: Record<string, unknown>;
    }>`SELECT action, target_id, actor_type, summary FROM audit_events
       WHERE target_id = ${body.bulk_action_id}
          OR summary->>'bulk_action_id' = ${body.bulk_action_id}
       ORDER BY id`.execute(prod.db);
    expect(audit.rows[0]).toMatchObject({
      action: 'bulk_cancel',
      actor_type: 'demo_token',
      summary: { total: 3, filter: { workflowId: 'wf_bulk_cancel' } },
    });
    expect(audit.rows.slice(1).map((r) => r.action)).toEqual([
      'cancelled',
      'cancelled',
      'cancelled',
    ]);
    expect(new Set(audit.rows.slice(1).map((r) => r.target_id))).toEqual(new Set([...live, live3]));
  });

  it('REQ-232: bulk re-run starts each finished run again once, its own input, and never picks up its own re-runs', async () => {
    await published('wf_bulk_rerun');
    const failed = [await runOf('wf_bulk_rerun', 'failed'), await runOf('wf_bulk_rerun', 'failed')];
    await runOf('wf_bulk_rerun');
    const id = await created('rerun', {
      filter: { workflowId: 'wf_bulk_rerun', status: ['failed'] },
      expected_count: 2,
    });
    const end = await drain(id);
    expect(end).toMatchObject({
      status: 'done',
      version: 'original',
      counts: { done: 2, skipped: 0, failed: 0 },
    });
    const reruns = await sql<{ rerun_of: string; trigger_type: string; input: unknown }>`
      SELECT rerun_of, trigger_type, input FROM runs WHERE rerun_of IS NOT NULL
        AND workflow_id = 'wf_bulk_rerun' ORDER BY rerun_of`.execute(prod.db);
    expect(reruns.rows.map((r) => r.rerun_of)).toEqual([...failed].sort());
    expect(reruns.rows[0]).toMatchObject({ trigger_type: 'manual', input: { n: 1 } });
    const items = await sql<{ new_run_id: string | null }>`
      SELECT new_run_id FROM bulk_action_runs WHERE bulk_action_id = ${id}`.execute(prod.db);
    expect(items.rows.every((r) => r.new_run_id?.startsWith('run_') === true)).toBe(true);

    // Even when the re-runs fail too, a second tick finds nothing more: the set was frozen.
    await sql`UPDATE runs SET status = 'failed', finished_at = now()
              WHERE rerun_of IS NOT NULL AND workflow_id = 'wf_bulk_rerun'`.execute(prod.db);
    expect(await prod.bulkProcessor?.tick()).toBe(0);
  });

  it('REQ-232: a run that changed since the request is skipped, not failed', async () => {
    await published('wf_bulk_skip');
    const a = await runOf('wf_bulk_skip');
    const b = await runOf('wf_bulk_skip');
    const id = await created('cancel', { filter: { workflowId: 'wf_bulk_skip' } });
    // b finishes on its own before the processor reaches it.
    await sql`UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = ${b}`.execute(
      prod.db,
    );
    await sql`UPDATE jobs SET state = 'done' WHERE run_id = ${b}`.execute(prod.db);
    const end = await drain(id);
    expect(end.counts).toEqual({ pending: 0, done: 1, skipped: 1, failed: 0 });
    expect(await status(a)).toBe('cancelled');
    const skipped = await sql<{ code: string }>`
      SELECT code FROM bulk_action_runs WHERE bulk_action_id = ${id} AND run_id = ${b}`.execute(
      prod.db,
    );
    expect(skipped.rows[0]?.code).toBe('run_already_terminal');
  });

  it('REQ-232: a run whose re-run is refused is recorded as failed with the code', async () => {
    await published('wf_bulk_fail');
    const r = await runOf('wf_bulk_fail', 'failed');
    // A run from before versions can only be re-run with "current" (D-326).
    await sql`UPDATE runs SET workflow_version = NULL WHERE id = ${r}`.execute(prod.db);
    const id = await created('rerun', { filter: { workflowId: 'wf_bulk_fail' } });
    const end = await drain(id);
    expect(end.counts).toEqual({ pending: 0, done: 0, skipped: 0, failed: 1 });
    const row = await sql<{ code: string }>`
      SELECT code FROM bulk_action_runs WHERE bulk_action_id = ${id}`.execute(prod.db);
    expect(row.rows[0]?.code).toBe('invalid_request');
  });

  it('REQ-232: stop skips what is left, and frees the workspace for the next bulk action', async () => {
    await published('wf_bulk_stop');
    for (let i = 0; i < 4; i += 1) await runOf('wf_bulk_stop');
    const id = await created('cancel', { filter: { workflowId: 'wf_bulk_stop' } });
    // A second one while it is active is refused.
    const busy = await create('cancel', { filter: { workflowId: 'wf_bulk_stop' } });
    expect(busy.statusCode).toBe(409);
    expect(ErrorBody.parse(JSON.parse(busy.body)).error.code).toBe('bulk_action_active');

    expect(await prod.bulkProcessor?.tick()).toBe(2);
    const stop = await send(prod, 'POST', `/bulk-actions/${id}/stop`);
    expect(stop.statusCode, stop.body).toBe(200);
    expect(BulkAction.parse(JSON.parse(stop.body))).toMatchObject({
      status: 'stopped',
      counts: { pending: 0, done: 2, skipped: 2 },
    });
    expect(await prod.bulkProcessor?.tick()).toBe(0);
    // Stopping again changes nothing; the audit trail has one stop.
    expect((await send(prod, 'POST', `/bulk-actions/${id}/stop`)).statusCode).toBe(200);
    const stops = await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_events
      WHERE action = 'bulk_stopped' AND target_id = ${id}`.execute(prod.db);
    expect(stops.rows[0]?.n).toBe(1);
    expect((await create('cancel', { filter: { workflowId: 'wf_bulk_stop' } })).statusCode).toBe(
      202,
    );
    // Leave the workspace free for the other tests.
    const active = await sql<{ id: string }>`SELECT id FROM bulk_actions
      WHERE status IN ('queued', 'running')`.execute(prod.db);
    for (const a of active.rows) await send(prod, 'POST', `/bulk-actions/${a.id}/stop`);
  });

  it('REQ-232: refuses without confirm, without a filter, past the cap, and when the count changed', async () => {
    await published('wf_bulk_refuse');
    for (let i = 0; i < 6; i += 1) await runOf('wf_bulk_refuse');
    const code = async (kind: 'cancel' | 'rerun', body: unknown) => {
      const res = await send(prod, 'POST', `/bulk-actions/${kind}`, body);
      return [res.statusCode, ErrorBody.parse(JSON.parse(res.body)).error.code];
    };
    const filter = { workflowId: 'wf_bulk_refuse' };
    expect(await code('cancel', { filter })).toEqual([400, 'invalid_request']);
    expect(await code('cancel', { confirm: false, filter })).toEqual([400, 'invalid_request']);
    expect(await code('cancel', { confirm: true, filter: {} })).toEqual([400, 'invalid_request']);
    expect(await code('cancel', { confirm: true, filter: { status: ['nope'] } })).toEqual([
      400,
      'invalid_request',
    ]);
    expect(
      await code('cancel', {
        confirm: true,
        filter: { createdFrom: '2026-11-02T00:00:00Z', createdTo: '2026-11-01T00:00:00Z' },
      }),
    ).toEqual([400, 'invalid_request']);
    // Six live runs, a cap of five: nothing is created.
    expect(await code('cancel', { confirm: true, filter })).toEqual([422, 'range_too_large']);
    expect(
      await code('cancel', { confirm: true, filter: { ...filter }, expected_count: 9 }),
    ).toEqual([422, 'range_too_large']);
    expect(
      await code('cancel', {
        confirm: true,
        filter: { ...filter, idPrefix: 'run_' },
        expected_count: 1,
      }),
    ).toEqual([422, 'range_too_large']);
    const narrow = {
      workflowId: 'wf_bulk_refuse',
      status: ['queued'],
      createdTo: '2000-01-01T00:00:00Z',
    };
    expect(await code('rerun', { confirm: true, filter: narrow, expected_count: 3 })).toEqual([
      409,
      'bulk_count_changed',
    ]);
    const none = await sql<{ n: number }>`SELECT count(*)::int AS n FROM bulk_actions
      WHERE filter->>'workflowId' = 'wf_bulk_refuse'`.execute(prod.db);
    expect(none.rows[0]?.n).toBe(0);
    // A filter that matches nothing is done at once.
    const empty = await create('rerun', { filter: narrow });
    expect(BulkActionCreated.parse(JSON.parse(empty.body))).toMatchObject({
      status: 'done',
      total: 0,
    });
    expect((await send(prod, 'GET', '/bulk-actions/bulk_missing')).statusCode).toBe(404);
    expect((await send(prod, 'POST', '/bulk-actions/bulk_missing/stop')).statusCode).toBe(404);
  });

  it('REQ-232: API keys need runs:write to act and runs:read to watch', async () => {
    let n = 0;
    const mint = async (scopes: string[]) => {
      n += 1;
      const k = mintApiKey('test');
      await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
        id: `key_bulk_${String(n)}`,
        name: 'bulk',
        prefix: k.prefix,
        secretSha256: k.secretSha256,
        scopes,
        createdByUserId: null,
        expiresAt: null,
      });
      return { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' };
    };
    const reader = await mint(['runs:read']);
    const writer = await mint(['runs:write']);
    const payload = JSON.stringify({ confirm: true, filter: { workflowId: 'wf_none' } });
    for (const url of ['/bulk-actions/cancel', '/bulk-actions/rerun']) {
      const no = await prod.app.inject({ method: 'POST', url, headers: reader, payload });
      expect(no.statusCode).toBe(403);
    }
    const yes = await prod.app.inject({
      method: 'POST',
      url: '/bulk-actions/rerun',
      headers: writer,
      payload,
    });
    expect(yes.statusCode, yes.body).toBe(202);
    const id = BulkActionCreated.parse(JSON.parse(yes.body)).bulk_action_id;
    const read = await prod.app.inject({
      method: 'GET',
      url: `/bulk-actions/${id}`,
      headers: { authorization: reader.authorization },
    });
    expect(read.statusCode).toBe(200);
  });

  it('REQ-232: graded has no bulk routes', async () => {
    const res = await send(graded, 'POST', '/bulk-actions/cancel', {
      confirm: true,
      filter: { workflowId: 'x' },
    });
    expect(res.statusCode).toBe(404);
  });
});
