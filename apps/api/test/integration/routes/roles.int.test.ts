import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  SessionView,
  TriggerResponse,
  Workflow,
  type WorkspaceRole,
} from '@relay/contract';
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
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createAccessAdminService } from '../../../src/services/access-admin-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const SLOW = 'wf_slow_fulfillment';
const RUNAWAY = 'wf_runaway';
const EXPENSE = 'wf_expense_approval';

let h: ApiHarness;
let seq = 0;

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_FAILURE_ROUTING: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const access = () =>
  createAccessAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      members: createMembersRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
  });

interface Member {
  readonly email: string;
  readonly headers: Record<string, string>;
}

/** A signed-in user with `role`, given a session row directly (login itself is REQ-211's test). */
async function member(role: WorkspaceRole): Promise<Member> {
  seq += 1;
  const email = `role${String(seq)}@example.com`;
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

const call = (who: Member | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: { ...(who === null ? AUTH : who.headers), ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

/** A run of `workflowId` started with the demo token. */
async function runOf(workflowId: string): Promise<string> {
  const res = await call(null, 'POST', `/workflows/${workflowId}/trigger`, { input: {} });
  expect(res.statusCode).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** An expense run paused at its gate, with a pending approval. */
async function pendingApproval(): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_role_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return approvalId;
}

describe('roles on platform routes (REQ-213)', () => {
  it('REQ-238: a source-only editor grant cannot publish or roll back a failure handler binding', async () => {
    const source = 'wf_roles_source';
    const handler = 'wf_roles_handler';
    const def = {
      name: 'Failure routing grant check',
      entry: 'say',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'hi' },
          next: null,
        },
      ],
    };
    const bound = {
      ...def,
      id: source,
      trigger: { type: 'manual' },
      on_failure: { workflow_id: handler },
    };
    const unbound = { ...def, id: source, trigger: { type: 'manual' } };
    const workflow = `/workflows/${source}`;
    const publish = `${workflow}/publish`;
    const rollback = `${workflow}/versions/1/rollback`;
    const editor = await member('viewer');
    expect(
      (
        await call(null, 'POST', '/workflows', {
          ...def,
          id: handler,
          trigger: { type: 'on_failure' },
        })
      ).statusCode,
    ).toBe(201);
    expect((await call(null, 'POST', `/workflows/${handler}/publish`)).statusCode).toBe(200);
    expect((await call(null, 'POST', '/workflows', bound)).statusCode).toBe(201);
    expect((await access().grant(editor.email, source, 'editor')).ok).toBe(true);

    const expectForbidden = async (url: string) => {
      const response = await call(editor, 'POST', url);
      expect(response.statusCode, response.body).toBe(403);
      expect(errorOf(response.body)).toEqual({
        code: 'forbidden',
        message: 'The viewer role does not allow runs:trigger',
      });
    };
    await expectForbidden(publish);
    expect((await call(null, 'POST', publish)).statusCode).toBe(200);
    expect((await call(editor, 'PUT', workflow, unbound)).statusCode).toBe(200);
    expect((await call(editor, 'POST', publish)).statusCode).toBe(200);

    const before = await call(editor, 'GET', workflow);
    await expectForbidden(rollback);
    const after = await call(editor, 'GET', workflow);
    expect(Workflow.parse(after.json())).toEqual(Workflow.parse(before.json()));

    expect((await access().grant(editor.email, handler, 'editor')).ok).toBe(true);
    expect((await call(editor, 'POST', rollback)).statusCode).toBe(200);
    expect((await call(editor, 'POST', publish)).statusCode).toBe(200);
  });

  it('REQ-213: each role reaches exactly what the matrix gives it', async () => {
    const roles: readonly WorkspaceRole[] = ['viewer', 'approver', 'editor', 'admin', 'owner'];
    for (const role of roles) {
      const m = await member(role);
      const rank = roles.indexOf(role);
      expect((await call(m, 'GET', '/workflows')).statusCode, role).toBe(200);
      expect((await call(m, 'GET', '/runs')).statusCode, role).toBe(200);
      expect((await call(m, 'GET', '/approvals')).statusCode, role).toBe(200);
      expect((await call(m, 'GET', '/ops/flags')).statusCode, role).toBe(200);

      const decide = await call(m, 'POST', `/approvals/${await pendingApproval()}/approve`);
      expect(decide.statusCode, `${role} decide`).toBe(rank >= 1 ? 200 : 403);

      const trigger = await call(m, 'POST', `/workflows/${SLOW}/trigger`, { input: {} });
      expect(trigger.statusCode, `${role} trigger`).toBe(rank >= 2 ? 202 : 403);
      const cancel = await call(m, 'POST', `/runs/${await runOf(SLOW)}/cancel`);
      expect(cancel.statusCode, `${role} cancel`).toBe(rank >= 2 ? 200 : 403);

      // Every workflow change needs editor: create, compile, edit and publish.
      const create = await call(m, 'POST', '/workflows', { name: 'x' });
      expect(create.statusCode === 403, `${role} create`).toBe(rank < 2);
      const compile = await call(m, 'POST', '/workflows/compile', { prompt: 'x' });
      expect(compile.statusCode === 403, `${role} compile`).toBe(rank < 2);
      const edit = await call(m, 'PUT', `/workflows/${RUNAWAY}`, { name: 'x' });
      expect(edit.statusCode === 403, `${role} edit`).toBe(rank < 2);
      const publish = await call(m, 'POST', `/workflows/${RUNAWAY}/publish`);
      expect(publish.statusCode === 403, `${role} publish`).toBe(rank < 2);

      const keys = await call(m, 'GET', '/api-keys');
      expect(keys.statusCode, `${role} keys`).toBe(rank >= 3 ? 200 : 403);
      if (rank < 3) {
        expect(errorOf(keys.body)).toEqual({
          code: 'forbidden',
          message: `The ${role} role does not allow keys:manage`,
        });
      }
    }
  });

  it('REQ-213: an editor grant lets a viewer run that one workflow and cancel its runs', async () => {
    const m = await member('viewer');
    const granted = await access().grant(m.email, SLOW, 'editor');
    expect(granted.ok).toBe(true);
    expect((await call(m, 'POST', `/workflows/${SLOW}/trigger`, { input: {} })).statusCode).toBe(
      202,
    );
    expect((await call(m, 'POST', `/runs/${await runOf(SLOW)}/cancel`)).statusCode).toBe(200);
    const other = await call(m, 'POST', `/workflows/${RUNAWAY}/trigger`, { input: {} });
    expect(other.statusCode).toBe(403);
    expect(errorOf(other.body).message).toBe('The viewer role does not allow runs:trigger');
    expect((await call(m, 'POST', `/runs/${await runOf(RUNAWAY)}/cancel`)).statusCode).toBe(403);
    // Edit and publish follow the grant too: allowed past auth on SLOW, refused on RUNAWAY.
    expect((await call(m, 'PUT', `/workflows/${SLOW}`, { name: 'x' })).statusCode).not.toBe(403);
    expect((await call(m, 'PUT', `/workflows/${RUNAWAY}`, { name: 'x' })).statusCode).toBe(403);
    expect((await call(m, 'POST', `/workflows/${SLOW}/publish`)).statusCode).not.toBe(403);
    expect((await call(m, 'POST', `/workflows/${RUNAWAY}/publish`)).statusCode).toBe(403);
    // A grant is on one workflow, never on the workspace: it creates nothing new.
    expect((await call(m, 'POST', '/workflows', { name: 'x' })).statusCode).toBe(403);
    // A run that doesn't exist is refused, so a grant can't probe for run ids.
    expect((await call(m, 'POST', `/runs/run_${randomUUID()}/cancel`)).statusCode).toBe(403);
  });

  it('REQ-368: a workflow editor grant permits preview only on runs of that workflow', async () => {
    const viewer = await member('viewer');
    expect((await access().grant(viewer.email, SLOW, 'editor')).ok).toBe(true);
    const allowed = await runOf(SLOW);
    const denied = await runOf(RUNAWAY);
    for (const id of [allowed, denied]) {
      expect((await call(null, 'POST', `/runs/${id}/cancel`)).statusCode).toBe(200);
    }
    expect((await call(viewer, 'GET', `/runs/${allowed}/rerun/preview`)).statusCode).toBe(200);
    expect((await call(viewer, 'GET', `/runs/${denied}/rerun/preview`)).statusCode).toBe(403);
    expect(
      (await call(viewer, 'POST', `/runs/${denied}/rerun`, { confirm: true })).statusCode,
    ).toBe(403);
  });

  it("REQ-213: an approver grant decides that workflow's approvals only", async () => {
    const m = await member('viewer');
    expect((await access().grant(m.email, SLOW, 'approver')).ok).toBe(true);
    // The expense gate belongs to another workflow, so the grant on SLOW doesn't reach it.
    const refused = await call(m, 'POST', `/approvals/${await pendingApproval()}/approve`);
    expect(refused.statusCode).toBe(403);
    expect((await access().grant(m.email, EXPENSE, 'approver')).ok).toBe(true);
    const ok = await call(m, 'POST', `/approvals/${await pendingApproval()}/reject`);
    expect(ok.statusCode).toBe(200);
  });

  it('REQ-213: a role change or a removal applies at the next request', async () => {
    const m = await member('editor');
    expect((await call(m, 'POST', `/workflows/${SLOW}/trigger`, { input: {} })).statusCode).toBe(
      202,
    );
    expect((await access().setRole(m.email, 'viewer')).ok).toBe(true);
    expect((await call(m, 'POST', `/workflows/${SLOW}/trigger`, { input: {} })).statusCode).toBe(
      403,
    );
    expect((await access().remove(m.email)).ok).toBe(true);
    const gone = await call(m, 'GET', '/runs');
    expect(gone.statusCode).toBe(403);
    expect(errorOf(gone.body).message).toBe('You are not a member of this workspace');
    // The session itself still stands: the person is signed in, just not a member.
    expect((await call(m, 'GET', '/auth/session')).statusCode).toBe(200);
  });

  it('REQ-359: the session answer names the member’s current role, and none once removed', async () => {
    const roleOf = async (m: Member) => {
      const res = await call(m, 'GET', '/auth/session');
      expect(res.statusCode).toBe(200);
      return SessionView.parse(JSON.parse(res.body)).workspace_role;
    };
    const m = await member('approver');
    expect(await roleOf(m)).toBe('approver');
    expect((await access().setRole(m.email, 'admin')).ok).toBe(true);
    expect(await roleOf(m)).toBe('admin');
    expect((await access().remove(m.email)).ok).toBe(true);
    expect(await roleOf(m)).toBeUndefined();
  });

  it('REQ-213: the operator tool refuses an unknown email, a non-member grant and a missing workflow', async () => {
    const svc = access();
    const none = await svc.setRole('nobody@example.com', 'viewer');
    expect(none.ok ? null : none.error.message).toBe('email: no user has it');
    const m = await member('viewer');
    expect((await svc.remove(m.email)).ok).toBe(true);
    const notMember = await svc.grant(m.email, SLOW, 'editor');
    expect(notMember.ok ? null : notMember.error.message).toBe(
      'email: the user is not a member of this workspace',
    );
    await svc.setRole(m.email, 'viewer');
    const missing = await svc.grant(m.email, 'wf_missing', 'editor');
    expect(missing.ok ? null : missing.error.message).toBe(
      'workflow: no such workflow in this workspace',
    );
    const revoke = await svc.revoke(m.email, SLOW);
    expect(revoke.ok ? null : revoke.error.message).toBe('workflow: the user has no grant on it');
  });

  it('REQ-213: the demo token and bearer callers are not affected by roles', async () => {
    expect((await call(null, 'GET', '/api-keys')).statusCode).toBe(200);
    expect((await call(null, 'POST', `/workflows/${SLOW}/trigger`, { input: {} })).statusCode).toBe(
      202,
    );
  });

  it('REQ-223: managing secrets takes admin; an editor gets 403 on every secrets route', async () => {
    const editor = await member('editor');
    const admin = await member('admin');
    for (const [method, url, body] of [
      ['GET', '/secrets', undefined],
      ['GET', '/secrets/ROLE_KEY', undefined],
      ['PUT', '/secrets/ROLE_KEY', { value: 'v' }],
      ['POST', '/secrets/ROLE_KEY/versions/1/revoke', undefined],
    ] as const) {
      const res = await call(editor, method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect((await call(admin, 'PUT', '/secrets/ROLE_KEY', { value: 'v' })).statusCode).toBe(201);
    expect((await call(admin, 'GET', '/secrets/ROLE_KEY')).statusCode).toBe(200);
  });
});
