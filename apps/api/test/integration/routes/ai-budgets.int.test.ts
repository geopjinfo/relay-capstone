import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetChange,
  AiBudgets,
  API_KEY_SCOPES,
  ErrorBody,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-417 part one, D-1352: a workspace's AI budgets at /ai/budgets, kept nested
// (workspace ⊇ workflow ⊇ run), with this month's spend read from the cost ledger.

let prod: ApiHarness;
let noFlag: ApiHarness;
let graded: ApiHarness;
let admin: Record<string, string>;
let adminId: string;
let editor: Record<string, string>;
let viewer: Record<string, string>;
let wfA: string;
let wfB: string;

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole) {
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
    email: `budget-${randomUUID()}@example.com`,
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
    userId: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

beforeAll(async () => {
  [prod, noFlag, graded] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        // Sessions need a sign-in method on; budgets change only from a signed-in admin.
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_COST_LEDGER: 'true',
        RELAY_AI_BUDGETS: 'true',
      },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi(),
  ]);
  const a = await member(prod, 'admin');
  admin = a.headers;
  adminId = a.userId;
  editor = (await member(prod, 'editor')).headers;
  viewer = (await member(prod, 'viewer')).headers;
  wfA = await insertWorkflow(prod.tdb.pool);
  wfB = await insertWorkflow(prod.tdb.pool);
  await prod.tdb.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_budget_other', $1, 'Other')`,
    [DEFAULT_ORG_ID],
  );
  wfOther = await insertWorkflow(prod.tdb.pool, { workspaceId: 'ws_budget_other' });
});
let wfOther: string;
afterAll(async () => {
  await Promise.all([prod.close(), noFlag.close(), graded.close()]);
});

const put = (body: object, headers = admin) =>
  prod.app.inject({ method: 'PUT', url: '/ai/budgets', headers, payload: body });
const remove = (query: string, headers = admin) =>
  prod.app.inject({ method: 'DELETE', url: `/ai/budgets?${query}`, headers });
const list = (h: ApiHarness = prod, headers = viewer) =>
  h.app.inject({ method: 'GET', url: '/ai/budgets', headers });

async function budgets() {
  const res = await list();
  expect(res.statusCode, res.body).toBe(200);
  return AiBudgets.parse(res.json());
}

describe('AI budgets (REQ-417)', () => {
  it('REQ-417: an admin sets nested budgets and a viewer reads them with the spend booked this month', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source)
       VALUES ('ws_default', $1, 'run_budget_1', 1, 1, 1, 'ai', 'm', 'm', 1, 1, 400000, 'provider'),
              ('ws_default', $2, 'run_budget_2', 1, 1, 1, 'ai', 'm', 'm', 1, 1, 100000, 'provider')`,
      [wfA, wfB],
    );
    const first = await put({ scope: 'workspace', limit_micros: '10000000' });
    expect(first.statusCode, first.body).toBe(200);
    expect(AiBudgetChange.parse(first.json())).toEqual({ before: null, after: '10000000' });
    expect(
      (await put({ scope: 'workflow', workflow_id: wfA, limit_micros: '2000000' })).statusCode,
    ).toBe(200);
    expect((await put({ scope: 'run', limit_micros: '500000' })).statusCode).toBe(200);

    const body = await budgets();
    const now = new Date();
    expect(body.month_start).toBe(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    );
    expect(
      body.budgets.map((b) => [b.scope, b.workflow_id, b.limit_micros, b.spent_micros]),
    ).toEqual([
      ['workspace', null, '10000000', '500000'],
      ['workflow', wfA, '2000000', '400000'],
      ['run', null, '500000', null],
    ]);
    expect(body.budgets[0]?.updated_by).toBe(adminId);

    const again = await put({ scope: 'workspace', limit_micros: '12000000' });
    expect(AiBudgetChange.parse(again.json())).toEqual({ before: '10000000', after: '12000000' });
  });

  it('REQ-417: a budget larger than one it spends inside is 422 budget_not_nested and nothing changes', async () => {
    const before = await budgets();
    // A workflow budget above the workspace's.
    const wf = await put({ scope: 'workflow', workflow_id: wfB, limit_micros: '99000000' });
    expect(wf.statusCode, wf.body).toBe(422);
    const err = ErrorBody.parse(wf.json());
    expect(err.error.code).toBe('budget_not_nested');
    expect(err.error.details).toEqual([
      expect.objectContaining({ code: 'budget_not_nested', path: `workflow:${wfB}` }),
    ]);
    // A run cap for every workflow above a workflow's budget.
    const run = await put({ scope: 'run', limit_micros: '3000000' });
    expect(run.statusCode, run.body).toBe(422);
    // A run cap for one workflow above that workflow's budget.
    const runWf = await put({ scope: 'run', workflow_id: wfA, limit_micros: '2500000' });
    expect(runWf.statusCode, runWf.body).toBe(422);
    // Lowering the workspace under a workflow budget is refused too: the check is both ways.
    const ws = await put({ scope: 'workspace', limit_micros: '1000000' });
    expect(ws.statusCode, ws.body).toBe(422);
    expect(await budgets()).toEqual(before);
  });

  it('REQ-417: a workflow budget names a workflow of this workspace, and the workspace names none', async () => {
    const unknown = await put({ scope: 'workflow', workflow_id: 'wf_nowhere', limit_micros: '1' });
    expect(unknown.statusCode, unknown.body).toBe(404);
    const elsewhere = await put({ scope: 'workflow', workflow_id: wfOther, limit_micros: '1' });
    expect(elsewhere.statusCode, elsewhere.body).toBe(404);
    expect((await put({ scope: 'workflow', limit_micros: '1' })).statusCode).toBe(400);
    expect(
      (await put({ scope: 'workspace', workflow_id: wfA, limit_micros: '1' })).statusCode,
    ).toBe(400);
    for (const limit of ['-1', '1.5', '1000000000000001', '']) {
      const res = await put({ scope: 'workspace', limit_micros: limit });
      expect(res.statusCode, limit).toBe(400);
    }
  });

  it('REQ-417: removing a budget answers the limit it held, and an absent one is 404', async () => {
    const res = await remove('scope=run');
    expect(res.statusCode, res.body).toBe(200);
    expect(AiBudgetChange.parse(res.json())).toEqual({ before: '500000', after: null });
    expect((await remove('scope=run')).statusCode).toBe(404);
    expect((await remove('scope=workflow')).statusCode).toBe(400);
    expect((await budgets()).budgets.map((b) => b.scope)).toEqual(['workspace', 'workflow']);
  });

  it('REQ-417: every change is an audit event with the limit before and after', async () => {
    const rows = await prod.tdb.pool.query<{
      action: string;
      target_id: string;
      actor_id: string;
      summary: unknown;
    }>(
      `SELECT action, target_id, actor_id, summary FROM audit_events
       WHERE target_type = 'ai_budget' ORDER BY id`,
    );
    expect(rows.rows.map((r) => [r.action, r.target_id, r.actor_id, r.summary])).toEqual([
      [
        'ai_budget_changed',
        'workspace',
        adminId,
        { scope: 'workspace', workflow_id: null, before: null, after: '10000000' },
      ],
      [
        'ai_budget_changed',
        `workflow:${wfA}`,
        adminId,
        { scope: 'workflow', workflow_id: wfA, before: null, after: '2000000' },
      ],
      [
        'ai_budget_changed',
        'run',
        adminId,
        { scope: 'run', workflow_id: null, before: null, after: '500000' },
      ],
      [
        'ai_budget_changed',
        'workspace',
        adminId,
        { scope: 'workspace', workflow_id: null, before: '10000000', after: '12000000' },
      ],
      [
        'ai_budget_changed',
        'run',
        adminId,
        { scope: 'run', workflow_id: null, before: '500000', after: null },
      ],
    ]);
  });

  it('REQ-417: viewers and editors read budgets, but only owners and admins change them', async () => {
    for (const who of [viewer, editor]) {
      expect((await put({ scope: 'workspace', limit_micros: '1' }, who)).statusCode).toBe(403);
      expect((await remove('scope=workspace', who)).statusCode).toBe(403);
      expect((await list(prod, who)).statusCode).toBe(200);
    }
  });

  it('REQ-417: an owner changes budgets, and an API key holding every scope can not', async () => {
    const owner = (await member(prod, 'owner')).headers;
    const set = await put({ scope: 'run', workflow_id: wfA, limit_micros: '100' }, owner);
    expect(set.statusCode, set.body).toBe(200);
    expect((await remove(`scope=run&workflowId=${wfA}`, owner)).statusCode).toBe(200);
    const k = mintApiKey('test');
    await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
      id: 'key_budget_all',
      name: 'all scopes',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: [...API_KEY_SCOPES],
      createdByUserId: null,
      expiresAt: null,
    });
    const key = { authorization: `Bearer ${k.key}` };
    expect((await put({ scope: 'workspace', limit_micros: '1' }, key)).statusCode).toBe(403);
    expect((await remove('scope=workspace', key)).statusCode).toBe(403);
    expect((await list(prod, key)).statusCode).toBe(200);
  });

  it('REQ-417: the routes are absent without RELAY_AI_BUDGETS and under graded', async () => {
    expect((await list(noFlag, {})).statusCode).toBe(404);
    expect((await list(graded, {})).statusCode).toBe(404);
  });
});
