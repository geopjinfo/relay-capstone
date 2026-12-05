import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, RerunPreview, RerunResponse, Run, TriggerResponse } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

function def(id: string, message: string): Record<string, unknown> {
  return {
    id,
    name: `Rerun ${id}`,
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: 'say', type: 'notify', params: { channel: 'chat', to: '#x', message }, next: null },
    ],
  };
}

const send = (h: ApiHarness, method: 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function published(id: string, message = 'one'): Promise<void> {
  expect((await send(prod, 'POST', '/workflows', def(id, message))).statusCode).toBe(201);
  expect((await send(prod, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

/** A manual run of `id`, then marked finished as a worker would leave it. */
async function finishedRun(
  id: string,
  input: Record<string, unknown> = { order: 1 },
  status = 'failed',
): Promise<string> {
  const res = await send(prod, 'POST', `/workflows/${id}/trigger`, { input });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  await sql`UPDATE runs SET status = ${status}, finished_at = now() WHERE id = ${runId}`.execute(
    prod.db,
  );
  return runId;
}

const rerun = (runId: string, body: unknown = { confirm: true }) =>
  send(prod, 'POST', `/runs/${runId}/rerun`, body);

async function row(runId: string) {
  const res = await sql<{
    status: string;
    trigger_type: string;
    rerun_of: string | null;
    workflow_version: number;
    input: Record<string, unknown>;
    message: string;
    jobs: number;
  }>`SELECT r.status, r.trigger_type, r.rerun_of, r.workflow_version, r.input,
            r.definition_snapshot #>> '{nodes,0,params,message}' AS message,
            (SELECT count(*)::int FROM jobs j WHERE j.run_id = r.id) AS jobs
       FROM runs r WHERE r.id = ${runId}`.execute(prod.db);
  return res.rows[0];
}

async function keyFor(id: string, scopes: string[]) {
  const repo = createApiKeyRepository(prod.db, DEFAULT_SCOPE);
  const minted = mintApiKey('test');
  await repo.create({
    id,
    name: 'rerun',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes,
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' };
}

describe('re-run as a new run (REQ-230)', () => {
  it('REQ-230: a finished run starts again as a new queued run with its input; the original never reopens', async () => {
    await published('wf_r_same');
    const original = await finishedRun('wf_r_same', { order: 7 });
    const res = await rerun(original);
    expect(res.statusCode, res.body).toBe(202);
    const body = RerunResponse.parse(JSON.parse(res.body));
    expect(body).toMatchObject({ status: 'queued', rerun_of: original, workflow_version: 1 });
    expect(body.run_id).not.toBe(original);
    expect(await row(body.run_id)).toMatchObject({
      status: 'queued',
      trigger_type: 'manual',
      rerun_of: original,
      workflow_version: 1,
      input: { order: 7 },
      jobs: 1,
    });
    expect((await row(original))?.status).toBe('failed');
    const detail = await prod.app.inject({
      method: 'GET',
      url: `/runs/${body.run_id}`,
      headers: AUTH,
    });
    expect(Run.parse(JSON.parse(detail.body)).rerun_of).toBe(original);
    // The original's detail has no rerun_of: only a re-run carries it.
    const first = await prod.app.inject({ method: 'GET', url: `/runs/${original}`, headers: AUTH });
    expect(JSON.parse(first.body)).not.toHaveProperty('rerun_of');
    // Audited as a re-run by the caller, naming the run it re-runs.
    const audit = await sql<{ action: string; summary: Record<string, unknown> }>`
      SELECT action, summary FROM audit_events WHERE target_id = ${body.run_id}`.execute(prod.db);
    expect(audit.rows).toEqual([
      {
        action: 'rerun',
        summary: {
          workflow_id: 'wf_r_same',
          trigger_type: 'manual',
          rerun_of: original,
          workflow_version: 1,
        },
      },
    ]);
  });

  it('REQ-230: edited input replaces the original; a re-run of a re-run names its own parent', async () => {
    await published('wf_r_edit');
    const original = await finishedRun('wf_r_edit', { order: 1 }, 'succeeded');
    const edited = RerunResponse.parse(
      JSON.parse((await rerun(original, { confirm: true, input: { order: 2 } })).body),
    );
    expect((await row(edited.run_id))?.input).toEqual({ order: 2 });
    await sql`UPDATE runs SET status = 'cancelled', finished_at = now()
               WHERE id = ${edited.run_id}`.execute(prod.db);
    const again = RerunResponse.parse(JSON.parse((await rerun(edited.run_id)).body));
    expect(again.rerun_of).toBe(edited.run_id);
    expect((await row(again.run_id))?.input).toEqual({ order: 2 });
  });

  it('REQ-230: the original version by default (D-R), the serving one on request', async () => {
    await published('wf_r_ver', 'one');
    const original = await finishedRun('wf_r_ver');
    expect(
      (await send(prod, 'PUT', '/workflows/wf_r_ver', def('wf_r_ver', 'two'))).statusCode,
    ).toBe(200);
    expect((await send(prod, 'POST', '/workflows/wf_r_ver/publish')).statusCode).toBe(200);
    const same = RerunResponse.parse(JSON.parse((await rerun(original)).body));
    expect(same.workflow_version).toBe(1);
    expect(await row(same.run_id)).toMatchObject({ workflow_version: 1, message: 'one' });
    const current = RerunResponse.parse(
      JSON.parse((await rerun(original, { confirm: true, version: 'current' })).body),
    );
    expect(current.workflow_version).toBe(2);
    expect(await row(current.run_id)).toMatchObject({ workflow_version: 2, message: 'two' });
  });

  it('REQ-230: a live run, a missing confirm, an unknown run and a draft workflow are refused', async () => {
    await published('wf_r_no');
    const live = await send(prod, 'POST', '/workflows/wf_r_no/trigger', { input: {} });
    const liveId = TriggerResponse.parse(JSON.parse(live.body)).run_id;
    for (const status of ['queued', 'running', 'waiting_approval']) {
      await sql`UPDATE runs SET status = ${status},
                  started_at = CASE WHEN ${status} = 'queued' THEN NULL ELSE now() END
                 WHERE id = ${liveId}`.execute(prod.db);
      const busy = await rerun(liveId);
      expect(busy.statusCode, status).toBe(409);
      expect(ErrorBody.parse(JSON.parse(busy.body)).error.code).toBe('run_not_finished');
    }
    const finished = await finishedRun('wf_r_no');
    for (const body of [
      {},
      { confirm: false },
      { confirm: 'yes' },
      { confirm: true, version: 'v1' },
    ]) {
      const res = await rerun(finished, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await rerun('run_00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    // Back in draft: as a manual trigger, nothing starts.
    expect((await send(prod, 'PUT', '/workflows/wf_r_no', def('wf_r_no', 'edit'))).statusCode).toBe(
      200,
    );
    const draft = await rerun(finished);
    expect(draft.statusCode).toBe(409);
    expect(ErrorBody.parse(JSON.parse(draft.body)).error.code).toBe('workflow_not_published');
    const runs = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM runs WHERE rerun_of IS NOT NULL
         AND workflow_id = 'wf_r_no'`.execute(prod.db);
    expect(runs.rows[0]?.n).toBe(0);
  });

  it('REQ-230: a run from before versions re-runs only as the current version', async () => {
    await published('wf_r_old');
    const old = await finishedRun('wf_r_old');
    await sql`UPDATE runs SET workflow_version = NULL WHERE id = ${old}`.execute(prod.db);
    const refused = await rerun(old);
    expect(refused.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error.message).toContain('"current"');
    const current = await rerun(old, { confirm: true, version: 'current' });
    expect(current.statusCode, current.body).toBe(202);
  });

  it('REQ-230, REQ-212: a re-run takes the trigger permission: runs:read is refused, runs:write starts it', async () => {
    await published('wf_r_key');
    const original = await finishedRun('wf_r_key');
    const asKey = async (id: string, scopes: string[]) =>
      prod.app.inject({
        method: 'POST',
        url: `/runs/${original}/rerun`,
        headers: await keyFor(id, scopes),
        payload: JSON.stringify({ confirm: true }),
      });
    const reader = await asKey('key_rerun_read', ['runs:read']);
    expect(reader.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(reader.body)).error.code).toBe('forbidden');
    const writer = await asKey('key_rerun_write', ['runs:write']);
    expect(writer.statusCode, writer.body).toBe(202);
  });

  it('REQ-230: under graded the re-run route does not exist', async () => {
    expect((await send(graded, 'POST', '/workflows', def('wf_r_graded', 'x'))).statusCode).toBe(
      201,
    );
    const res = await send(graded, 'POST', '/runs/run_x/rerun', { confirm: true });
    expect(res.statusCode).toBe(404);
  });
});

describe('re-run impact preview (REQ-368)', () => {
  const preview = (h: ApiHarness, runId: string, headers: Record<string, string> = AUTH) =>
    h.app.inject({ method: 'GET', url: `/runs/${runId}/rerun/preview`, headers });

  it('REQ-368: repeated previews report the trace without writing runs, jobs or approvals', async () => {
    await published('wf_r_preview');
    const source = await finishedRun('wf_r_preview', {}, 'succeeded');
    await sql`INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
      VALUES (${source}, 1, 'say', 'notify', 'succeeded', ${source + ':1'})`.execute(prod.db);
    const counts = () =>
      sql`SELECT (SELECT count(*) FROM runs) AS runs,
      (SELECT count(*) FROM jobs) AS jobs, (SELECT count(*) FROM approvals) AS approvals`
        .execute(prod.db)
        .then((result) => result.rows);
    const before = await counts();
    const original = await row(source);
    const headers = await keyFor('key_preview_writer', ['runs:write']);
    for (let i = 0; i < 2; i++) {
      const res = await preview(prod, source, headers);
      expect(res.statusCode, res.body).toBe(200);
      expect(RerunPreview.parse(JSON.parse(res.body))).toEqual({
        already_happened: [{ node_id: 'say', step_seq: 1 }],
        may_have_happened: [],
        could_happen: [],
        gates: [],
        may_repeat_up_to: 1,
        idempotency_key_format: '{run_id}:{step_seq}',
      });
    }
    expect(await counts()).toEqual(before);
    expect(await row(source)).toEqual(original);
  });

  it('REQ-368: enforces re-run permission and scope and keeps graded and demo access at v1', async () => {
    await published('wf_r_preview_scope');
    const source = await finishedRun('wf_r_preview_scope');
    const reader = await keyFor('key_preview_reader', ['runs:read']);
    const writer = await keyFor('key_preview_scope', ['runs:write']);
    expect((await preview(prod, source, {})).statusCode).toBe(401);
    expect((await preview(prod, source, reader)).statusCode).toBe(403);
    expect((await preview(prod, 'run_unknown', writer)).statusCode).toBe(404);
    const live = await send(prod, 'POST', '/workflows/wf_r_preview_scope/trigger', { input: {} });
    const liveId = TriggerResponse.parse(JSON.parse(live.body)).run_id;
    const busy = await preview(prod, liveId, writer);
    expect(busy.statusCode).toBe(409);
    expect(ErrorBody.parse(JSON.parse(busy.body)).error.code).toBe('run_not_finished');
    expect((await preview(prod, source)).statusCode).toBe(404);
    expect((await preview(graded, source)).statusCode).toBe(404);
  });
});
