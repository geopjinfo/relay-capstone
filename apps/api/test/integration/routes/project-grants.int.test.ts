import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  Project,
  TriggerResponse,
  WorkspaceMembers,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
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
      RELAY_WORKSPACE_PROJECTS: 'true',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

interface Member {
  readonly email: string;
  readonly headers: Record<string, string>;
}

/** A signed-in user with `role`, given a session row directly. */
async function member(role: WorkspaceRole): Promise<Member> {
  seq += 1;
  const email = `grants${String(seq)}@example.com`;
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

const call = (
  who: Member | null,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  body?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: { ...(who === null ? AUTH : who.headers), ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

async function userIdOf(admin: Member, email: string): Promise<string> {
  const res = await call(admin, 'GET', '/workspace/members');
  const found = WorkspaceMembers.parse(JSON.parse(res.body)).members.find((m) => m.email === email);
  if (found === undefined) throw new Error(`no member ${email}`);
  return found.user_id;
}

async function runOf(workflowId: string): Promise<string> {
  const res = await call(null, 'POST', `/workflows/${workflowId}/trigger`, { input: {} });
  expect(res.statusCode).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

describe('REQ-451: project grants on platform routes', () => {
  it('REQ-451: a viewer grant on a parent project narrows an editor on workflows nested under it', async () => {
    const admin = await member('admin');
    const editor = await member('editor');
    const editorId = await userIdOf(admin, editor.email);
    const parent = Project.parse(
      JSON.parse((await call(admin, 'POST', '/projects', { name: 'Restricted' })).body),
    );
    const child = Project.parse(
      JSON.parse(
        (await call(admin, 'POST', '/projects', { name: 'Restricted child', parent_id: parent.id }))
          .body,
      ),
    );
    for (const wf of [SLOW, EXPENSE]) {
      expect(
        (await call(admin, 'PUT', `/workflows/${wf}/project`, { project_id: child.id })).statusCode,
      ).toBe(204);
    }
    const grantUrl = `/projects/${parent.id}/grants/${editorId}`;
    const set = await call(admin, 'PUT', grantUrl, { role: 'viewer' });
    expect(set.statusCode, set.body).toBe(200);

    const trigger = await call(editor, 'POST', `/workflows/${SLOW}/trigger`, { input: {} });
    expect(trigger.statusCode).toBe(403);
    expect(errorOf(trigger.body).message).toBe('The viewer role does not allow runs:trigger');
    // Outside the project the editor role is untouched.
    expect(
      (await call(editor, 'POST', `/workflows/${RUNAWAY}/trigger`, { input: {} })).statusCode,
    ).toBe(202);
    const run = await runOf(SLOW);
    expect((await call(editor, 'POST', `/runs/${run}/cancel`)).statusCode).toBe(403);
    expect((await call(editor, 'GET', `/runs/${run}`)).statusCode).toBe(200);
    expect(
      (await call(editor, 'POST', '/bulk-actions/cancel', { filter: { workflowId: RUNAWAY } }))
        .statusCode,
    ).toBe(403);

    const approvalRun = await runOf(EXPENSE);
    const approvalId = `apr_grants_${String((seq += 1))}`;
    await pauseAtApproval(h.db, approvalRun, { approvalId });
    const approve = await call(editor, 'POST', `/approvals/${approvalId}/approve`, {});
    expect(approve.statusCode).toBe(403);

    // Removing the grant gives the editor role back on the next request.
    expect((await call(admin, 'DELETE', grantUrl)).statusCode).toBe(204);
    expect(
      (await call(editor, 'POST', `/workflows/${SLOW}/trigger`, { input: {} })).statusCode,
    ).toBe(202);
  });

  it('REQ-451: an admin cannot be narrowed and an editor cannot manage grants', async () => {
    const admin = await member('admin');
    const other = await member('admin');
    const editor = await member('editor');
    const project = Project.parse(
      JSON.parse((await call(admin, 'POST', '/projects', { name: 'Admins only' })).body),
    );
    const refused = await call(
      admin,
      'PUT',
      `/projects/${project.id}/grants/${await userIdOf(admin, other.email)}`,
      { role: 'viewer' },
    );
    expect([refused.statusCode, errorOf(refused.body).code]).toEqual([
      409,
      'project_grant_invalid',
    ]);
    expect((await call(editor, 'GET', `/projects/${project.id}/grants`)).statusCode).toBe(403);
    // Grants need a person: the demo token, which carries no user, is refused.
    expect((await call(null, 'GET', `/projects/${project.id}/grants`)).statusCode).toBe(403);
  });
});
