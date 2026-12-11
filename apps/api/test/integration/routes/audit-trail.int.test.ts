import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CreatedApiKey, TriggerResponse, type WorkspaceRole } from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createMembersRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  sealAuditEvents,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createAccessAdminService } from '../../../src/services/access-admin-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
let seq = 0;

function draft(id: string, name = `Draft ${id}`): Record<string, unknown> {
  return {
    id,
    name,
    trigger: { type: 'manual' },
    entry: 'hello',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'hello',
        type: 'notify',
        params: { channel: 'chat', to: '#audit-body-marker', message: 'hi' },
        next: null,
      },
    ],
  };
}

const userUow = (h: ApiHarness) =>
  createUnitOfWork(h.db, (ex) => ({
    users: createUserRepository(ex),
    access: createAccessRepository(ex, DEFAULT_SCOPE),
    members: createMembersRepository(ex, DEFAULT_SCOPE),
    audit: createAuditRepository(ex),
  }));

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(
  h: ApiHarness,
  role: WorkspaceRole,
): Promise<{ id: string; email: string; headers: Record<string, string> }> {
  seq += 1;
  const email = `audit${String(seq)}@example.com`;
  const made = await createUserAdminService({
    uow: userUow(h),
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
    id: made.value.userId,
    email,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

/** The audit rows after `afterId`, in commit order. */
async function auditAfter(h: ApiHarness, afterId: string) {
  return h.db
    .selectFrom('audit_events')
    .select([
      'id',
      'workspace_id',
      'actor_type',
      'actor_id',
      'channel',
      'area',
      'action',
      'target_type',
      'target_id',
      'outcome',
      'summary',
      'request_id',
      'trace_id',
    ])
    .where('id', '>', afterId)
    .orderBy('id')
    .execute();
}

async function lastAuditId(h: ApiHarness): Promise<string> {
  const row = await h.db
    .selectFrom('audit_events')
    .select((eb) => eb.fn.max('id').as('id'))
    .executeTakeFirst();
  return row?.id ?? '0';
}

/** An expense run paused at its gate, with a pending approval. */
async function pendingApproval(h: ApiHarness): Promise<{ approvalId: string; runId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_audit_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { approvalId, runId: run_id };
}

describe('audit trail (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const send = (method: 'POST' | 'PUT', url: string, who: Record<string, string>, body?: unknown) =>
    h.app.inject({
      method,
      url,
      headers: { ...who, ...JSON_TYPE },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  it('REQ-215: each audited action writes one row naming who, how, what and the request', async () => {
    const owner = await member(h, 'owner');
    const start = await lastAuditId(h);
    const as = { ...owner.headers, 'x-request-id': 'req-audit-create' };
    expect((await send('POST', '/workflows', as, draft('wf_audit_a'))).statusCode).toBe(201);
    const edited = draft('wf_audit_a', 'Renamed');
    expect((await send('PUT', '/workflows/wf_audit_a', owner.headers, edited)).statusCode).toBe(
      200,
    );
    expect((await send('POST', '/workflows/wf_audit_a/publish', owner.headers)).statusCode).toBe(
      200,
    );
    const trig = await send('POST', '/workflows/wf_audit_a/trigger', AUTH, { input: {} });
    const { run_id: runId } = TriggerResponse.parse(JSON.parse(trig.body));
    expect((await send('POST', `/runs/${runId}/cancel`, owner.headers)).statusCode).toBe(200);
    const { approvalId, runId: gated } = await pendingApproval(h);
    const decided = await send('POST', `/approvals/${approvalId}/reject`, AUTH, {
      comment: 'over budget',
    });
    expect(decided.statusCode).toBe(200);
    const made = await send('POST', '/api-keys', owner.headers, {
      name: 'audit-ci',
      scopes: ['runs:read'],
    });
    expect(made.statusCode).toBe(201);
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    expect((await send('POST', `/api-keys/${key.id}/revoke`, owner.headers)).statusCode).toBe(200);
    const viewer = await member(h, 'viewer');
    expect(
      (await createAccessAdminService({ uow: userUow(h) }).grant(viewer.email, EXPENSE, 'editor'))
        .ok,
    ).toBe(true);

    const rows = await auditAfter(h, start);
    expect(
      rows.map((r) => [r.actor_type, r.channel, r.area, r.action, r.target_type, r.target_id]),
    ).toEqual([
      ['user', 'console', 'workflows', 'created', 'workflow', 'wf_audit_a'],
      ['user', 'console', 'workflows', 'updated', 'workflow', 'wf_audit_a'],
      ['user', 'console', 'workflows', 'published', 'workflow', 'wf_audit_a'],
      ['demo_token', 'api', 'runs', 'triggered', 'run', runId],
      ['user', 'console', 'runs', 'cancelled', 'run', runId],
      ['demo_token', 'api', 'approvals', 'rejected', 'approval', approvalId],
      ['user', 'console', 'api_keys', 'created', 'api_key', key.id],
      ['user', 'console', 'api_keys', 'revoked', 'api_key', key.id],
      ['system', 'cli', 'members', 'user_created', 'user', viewer.id],
      ['system', 'cli', 'members', 'grant_set', 'user', viewer.id],
    ]);
    for (const r of rows) {
      expect(r.workspace_id).toBe(DEFAULT_WORKSPACE_ID);
      expect(r.outcome).toBe('success');
      expect(r.actor_id).toBe(r.actor_type === 'user' ? owner.id : null);
      // A request's row names it; the command-line tools have none.
      if (r.channel === 'cli') expect(r.request_id).toBeNull();
      else expect(r.request_id).toMatch(/\S/);
    }
    expect(rows[0]?.request_id).toBe('req-audit-create');
    expect(rows[1]?.summary).toEqual({
      before: { name: 'Draft wf_audit_a', status: 'draft' },
      after: { name: 'Renamed', status: 'draft' },
    });
    expect(rows[4]?.summary).toEqual({
      workflow_id: 'wf_audit_a',
      before: { status: 'queued' },
      after: { status: 'cancelled' },
    });
    expect(rows[5]?.summary).toMatchObject({
      run_id: gated,
      workflow_id: EXPENSE,
      comment: 'over budget',
      after: { run_status: 'cancelled' },
    });
    expect(rows[9]?.summary).toEqual({ workflow_id: EXPENSE, after: { role: 'editor' } });
    // Never a definition body, a key, an email or a webhook secret.
    const all = JSON.stringify(rows.map((r) => r.summary));
    for (const secret of ['#audit-body-marker', key.key, viewer.email, 'whsec_']) {
      expect(all).not.toContain(secret);
    }
  });

  it('REQ-215: a rollback writes one rolled_back row naming the version it restored', async () => {
    const owner = await member(h, 'owner');
    expect((await send('POST', '/workflows', owner.headers, draft('wf_audit_rb'))).statusCode).toBe(
      201,
    );
    await send('POST', '/workflows/wf_audit_rb/publish', owner.headers);
    await send('PUT', '/workflows/wf_audit_rb', owner.headers, draft('wf_audit_rb', 'Second'));
    await send('POST', '/workflows/wf_audit_rb/publish', owner.headers);
    const start = await lastAuditId(h);
    const back = await send('POST', '/workflows/wf_audit_rb/versions/1/rollback', owner.headers);
    expect(back.statusCode).toBe(200);
    const rows = await auditAfter(h, start);
    expect(rows.map((r) => [r.actor_type, r.channel, r.action, r.target_id])).toEqual([
      ['user', 'console', 'rolled_back', 'wf_audit_rb'],
    ]);
    expect(rows[0]?.actor_id).toBe(owner.id);
    expect(rows[0]?.summary).toMatchObject({
      before: { status: 'published', version: 2 },
      after: { status: 'published', version: 3 },
      new_version: true,
      from_version: 1,
    });
    // A refused rollback (no such version) writes nothing.
    const after = await lastAuditId(h);
    expect(
      (await send('POST', '/workflows/wf_audit_rb/versions/42/rollback', owner.headers)).statusCode,
    ).toBe(404);
    expect(await auditAfter(h, after)).toEqual([]);
  });

  it('REQ-215: a refused or failed request leaves no row', async () => {
    const editor = await member(h, 'editor');
    const start = await lastAuditId(h);
    const missing = [
      await send('POST', '/workflows/wf_audit_none/publish', AUTH),
      await send('POST', '/workflows/wf_audit_none/trigger', AUTH, { input: {} }),
      await send('POST', `/runs/run_${randomUUID()}/cancel`, AUTH),
      await send('POST', '/approvals/apr_audit_none/approve', AUTH, {}),
      // An editor may not manage keys: refused before any service runs.
      await send('POST', '/api-keys', editor.headers, { name: 'x', scopes: ['runs:read'] }),
    ];
    expect(missing.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 403]);
    await send('POST', '/workflows', AUTH, draft('wf_audit_b'));
    const dup = await send('POST', '/workflows', AUTH, draft('wf_audit_b'));
    expect(dup.statusCode).toBe(409);
    const rows = await auditAfter(h, start);
    expect(rows.map((r) => [r.action, r.target_id])).toEqual([['created', 'wf_audit_b']]);
  });

  it('REQ-215: a cancel mid-checkpoint waits on the job lock, then commits with its row; the sealer never waits', async () => {
    await send('POST', '/workflows', AUTH, draft('wf_audit_lock'));
    await send('POST', '/workflows/wf_audit_lock/publish', AUTH);
    const trig = await send('POST', '/workflows/wf_audit_lock/trigger', AUTH, { input: {} });
    const { run_id: runId } = TriggerResponse.parse(JSON.parse(trig.body));
    const start = await lastAuditId(h);
    let pending: ReturnType<typeof send> | undefined;
    let sealMs = Number.POSITIVE_INFINITY;
    await h.db.transaction().execute(async (trx) => {
      // A worker checkpoint in the D-067 order: the job row, then the run, then a row that
      // names the workspace (an FK check takes a KEY SHARE lock on it, as the audit insert does).
      await trx
        .selectFrom('jobs')
        .select('run_id')
        .where('run_id', '=', runId)
        .forUpdate()
        .execute();
      await trx
        .updateTable('jobs')
        .set({
          state: 'leased',
          lease_owner: 'w-audit',
          lease_expires_at: sql<Date>`now() + interval '30 seconds'`,
        })
        .where('run_id', '=', runId)
        .execute();
      await trx.updateTable('runs').set({ status: 'running' }).where('id', '=', runId).execute();
      pending = send('POST', `/runs/${runId}/cancel`, AUTH);
      await sleep(200);
      await sql`SELECT 1 FROM workspaces WHERE id = ${DEFAULT_WORKSPACE_ID} FOR KEY SHARE`.execute(
        trx,
      );
      // A seal pass while both transactions are open reads and returns at once.
      const t0 = performance.now();
      expect((await sealAuditEvents(h.db)).ran).toBe(true);
      sealMs = performance.now() - t0;
      await sleep(100);
    });
    const res = await pending;
    expect(res?.statusCode).toBe(202);
    expect(sealMs).toBeLessThan(1_000);
    const rows = await auditAfter(h, start);
    expect(rows.map((r) => [r.action, r.target_id])).toEqual([['cancel_requested', runId]]);
    expect(rows[0]?.summary).toMatchObject({ before: { status: 'running' } });
  });
});

describe('audit trail (graded)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi();
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-215: the graded profile audits its publish, trigger, cancel and decision as the demo token', async () => {
    const start = await lastAuditId(h);
    const send = (url: string, body?: unknown) =>
      h.app.inject({
        method: 'POST',
        url,
        headers: { ...AUTH, ...JSON_TYPE },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
    await send('/workflows', draft('wf_audit_g'));
    await send('/workflows/wf_audit_g/publish');
    const { run_id: runId } = TriggerResponse.parse(
      JSON.parse((await send('/workflows/wf_audit_g/trigger', { input: {} })).body),
    );
    await send(`/runs/${runId}/cancel`);
    const { approvalId } = await pendingApproval(h);
    // The graded decision takes no body, as in v1.
    expect((await send(`/approvals/${approvalId}/approve`)).statusCode).toBe(200);
    const rows = await auditAfter(h, start);
    expect(rows.map((r) => [r.actor_type, r.channel, r.area, r.action])).toEqual([
      ['demo_token', 'api', 'workflows', 'created'],
      ['demo_token', 'api', 'workflows', 'published'],
      ['demo_token', 'api', 'runs', 'triggered'],
      ['demo_token', 'api', 'runs', 'cancelled'],
      ['demo_token', 'api', 'approvals', 'approved'],
    ]);
  });
});
