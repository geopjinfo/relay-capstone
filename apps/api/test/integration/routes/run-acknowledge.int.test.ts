import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  RunAcknowledgement,
  ProductionRunList,
  TriggerResponse,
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
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    // Sessions need a sign-in method on, for the viewer below.
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } }),
    startApi(),
  ]);
  await publish(prod, 'wf_ack');
  await publish(graded, 'wf_ack');
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const send = (h: ApiHarness, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function publish(h: ApiHarness, id: string): Promise<void> {
  const created = await send(h, 'POST', '/workflows', {
    id,
    name: 'Acknowledge',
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
  });
  expect(created.statusCode, created.body).toBe(201);
  expect((await send(h, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
}

async function run(h: ApiHarness, status?: 'failed' | 'cancelled' | 'succeeded'): Promise<string> {
  const res = await send(h, 'POST', '/workflows/wf_ack/trigger', { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  if (status !== undefined)
    await sql`UPDATE runs SET status = ${status}, started_at = now(), finished_at = now()
      WHERE id = ${runId}`.execute(h.db);
  return runId;
}

async function attention(h: ApiHarness): Promise<string[]> {
  const res = await send(h, 'GET', '/runs?status=failed,cancelled&unacknowledged=true&limit=200');
  expect(res.statusCode, res.body).toBe(200);
  return ProductionRunList.parse(JSON.parse(res.body)).runs.map((r) => r.run_id);
}

async function acknowledgements(h: ApiHarness, runId: string) {
  const { rows } = await sql<{ actor_type: string; area: string; summary: unknown }>`
    SELECT actor_type, area, summary FROM audit_events
    WHERE action = 'acknowledged' AND target_type = 'run' AND target_id = ${runId}`.execute(h.db);
  return rows;
}

/** A signed-in member with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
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
    email: `ack-${randomUUID()}@example.com`,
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
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

const runRow = async (h: ApiHarness, runId: string) =>
  (await sql`SELECT * FROM runs WHERE id = ${runId}`.execute(h.db)).rows[0];

describe('run acknowledgement (REQ-372)', () => {
  it('REQ-372: a failed or cancelled run stays on the attention list until it is acknowledged', async () => {
    const failed = await run(prod, 'failed');
    const cancelled = await run(prod, 'cancelled');
    const succeeded = await run(prod, 'succeeded');
    const before = await attention(prod);
    expect(before).toEqual(expect.arrayContaining([failed, cancelled]));
    expect(before).not.toContain(succeeded);

    const res = await send(prod, 'POST', `/runs/${failed}/acknowledge`);
    expect(res.statusCode, res.body).toBe(200);
    expect(RunAcknowledgement.parse(JSON.parse(res.body)).run_id).toBe(failed);

    const after = await attention(prod);
    expect(after).not.toContain(failed);
    expect(after).toContain(cancelled);
    // The plain list is unchanged: the filter is opt-in.
    const all = await send(prod, 'GET', '/runs?status=failed&limit=200');
    expect(ProductionRunList.parse(JSON.parse(all.body)).runs.map((r) => r.run_id)).toContain(
      failed,
    );
  });

  it('REQ-372: the acknowledgement is one audit row and never changes the run', async () => {
    const runId = await run(prod, 'failed');
    const row = await runRow(prod, runId);
    const first = await send(prod, 'POST', `/runs/${runId}/acknowledge`);
    expect(first.statusCode, first.body).toBe(200);
    const again = await send(prod, 'POST', `/runs/${runId}/acknowledge`);
    expect(again.statusCode, again.body).toBe(200);
    // Again answers with the first time and writes nothing.
    expect(RunAcknowledgement.parse(JSON.parse(again.body))).toEqual(
      RunAcknowledgement.parse(JSON.parse(first.body)),
    );
    expect(await acknowledgements(prod, runId)).toEqual([
      {
        actor_type: 'demo_token',
        area: 'runs',
        summary: { status: 'failed', workflow_id: 'wf_ack' },
      },
    ]);
    expect(await runRow(prod, runId)).toEqual(row);
  });

  it('REQ-372: a run that has not finished cannot be acknowledged, and an unknown run is a 404', async () => {
    const queued = await run(prod);
    const live = await send(prod, 'POST', `/runs/${queued}/acknowledge`);
    expect(live.statusCode, live.body).toBe(409);
    expect(ErrorBody.parse(JSON.parse(live.body)).error.code).toBe('run_not_finished');
    expect(await acknowledgements(prod, queued)).toEqual([]);

    const missing = await send(prod, 'POST', '/runs/run_missing/acknowledge');
    expect(missing.statusCode, missing.body).toBe(404);
  });

  it('REQ-372: a viewer cannot acknowledge, and another workspace’s run is a 404', async () => {
    const runId = await run(prod, 'failed');
    const viewer = await member(prod, 'viewer');
    const refused = await prod.app.inject({
      method: 'POST',
      url: `/runs/${runId}/acknowledge`,
      headers: viewer,
    });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await acknowledgements(prod, runId)).toEqual([]);

    const otherWs = `ws_ack_${randomUUID().slice(0, 8)}`;
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ($2, $1, 'Other')`,
      [DEFAULT_ORG_ID, otherWs],
    );
    const wf = await insertWorkflow(prod.tdb.pool, { workspaceId: otherWs });
    const other = `run_${randomUUID()}`;
    await prod.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                         input, trace_id, started_at, finished_at)
       SELECT $1, w.id, w.workspace_id, w.definition, 'failed', 'manual', '{}', $3, now(), now()
       FROM workflows w WHERE w.id = $2`,
      [other, wf, randomUUID().replaceAll('-', '')],
    );
    const hidden = await send(prod, 'POST', `/runs/${other}/acknowledge`);
    expect(hidden.statusCode, hidden.body).toBe(404);
    expect(await acknowledgements(prod, other)).toEqual([]);
  });

  it('REQ-372: two acknowledgements at once write one audit row', async () => {
    const runId = await run(prod, 'cancelled');
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => send(prod, 'POST', `/runs/${runId}/acknowledge`)),
    );
    expect(answers.map((a) => a.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const times = new Set(
      answers.map((a) => RunAcknowledgement.parse(JSON.parse(a.body)).acknowledged_at),
    );
    expect(times.size).toBe(1);
    expect(await acknowledgements(prod, runId)).toHaveLength(1);
  });

  it('REQ-372: the graded profile has no acknowledge route and refuses the filter', async () => {
    const runId = await run(graded, 'failed');
    expect((await send(graded, 'POST', `/runs/${runId}/acknowledge`)).statusCode).toBe(404);
    const filtered = await send(graded, 'GET', '/runs?unacknowledged=true');
    expect(filtered.statusCode, filtered.body).toBe(400);
  });
});
