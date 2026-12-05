import { afterAll, beforeAll, expect, it } from 'vitest';
import { Project, Projects } from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { base32Decode } from '../../support/base32.js';

let h: ApiHarness;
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
afterAll(async () => h.close());

async function signIn(role: WorkspaceRole) {
  const password = 'correct horse battery staple';
  const email = `hierarchy-${role}@example.com`;
  const users = createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: createArgon2Hasher(),
  });
  const created = await users.create({
    email,
    password,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!created.ok) throw new Error(created.error.message);
  const step = Math.floor(Date.now() / 1_000 / TOTP_STEP_SECONDS);
  const code = totpAt(base32Decode(created.value.totpSecretBase32), step);
  const login = await h.app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-relay-csrf': '1' },
    payload: { email, password, code },
  });
  expect(login.statusCode).toBe(200);
  const cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  return { id: created.value.userId, headers: { cookie, 'x-relay-csrf': '1' } };
}

const auditRows = (targetType: string) =>
  h.db
    .selectFrom('audit_events')
    .select(['workspace_id', 'actor_id', 'channel', 'area', 'action', 'target_id', 'summary'])
    .where('target_type', '=', targetType)
    .where('action', 'like', '%project%')
    .orderBy('id')
    .execute();

it('REQ-448: an admin session groups a seeded workflow into a project end to end, with audit rows', async () => {
  const admin = await signIn('admin');
  const viewer = await signIn('viewer');

  const listed = await h.app.inject({ url: '/projects', headers: viewer.headers });
  expect(listed.statusCode).toBe(200);
  const [fallback] = Projects.parse(listed.json()).projects;
  expect(fallback).toMatchObject({ workspace_id: DEFAULT_WORKSPACE_ID, is_default: true });
  if (fallback === undefined) throw new Error('expected the default project');

  // Seeds were backfilled into the default project.
  const inDefault = await h.app.inject({
    url: `/workflows?project_id=${fallback.id}`,
    headers: viewer.headers,
  });
  expect(inDefault.json()).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'wf_runaway' })]),
  );

  const denied = await h.app.inject({
    method: 'POST',
    url: '/projects',
    headers: viewer.headers,
    payload: { name: 'Ops' },
  });
  expect(denied.statusCode).toBe(403);

  const created = await h.app.inject({
    method: 'POST',
    url: '/projects',
    headers: admin.headers,
    payload: { name: 'Ops' },
  });
  expect(created.statusCode).toBe(201);
  const ops = Project.parse(created.json());

  const assign = (projectId: string) =>
    h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_runaway/project',
      headers: admin.headers,
      payload: { project_id: projectId },
    });
  expect((await assign(ops.id)).statusCode).toBe(204);
  const page = await h.app.inject({
    url: `/workflows?project_id=${ops.id}&limit=10`,
    headers: viewer.headers,
  });
  expect(page.json()).toEqual({
    workflows: [expect.objectContaining({ id: 'wf_runaway' })],
    next_cursor: null,
  });

  const remove = () =>
    h.app.inject({ method: 'DELETE', url: `/projects/${ops.id}`, headers: admin.headers });
  const occupied = await remove();
  expect(occupied.statusCode).toBe(409);
  expect(occupied.json()).toMatchObject({ error: { code: 'project_not_deletable' } });
  expect((await assign(fallback.id)).statusCode).toBe(204);
  const fallbackDelete = await h.app.inject({
    method: 'DELETE',
    url: `/projects/${fallback.id}`,
    headers: admin.headers,
  });
  expect(fallbackDelete.statusCode).toBe(409);
  expect(fallbackDelete.json()).toMatchObject({ error: { code: 'project_not_deletable' } });
  expect((await remove()).statusCode).toBe(204);
  expect((await remove()).statusCode).toBe(404);

  const actor = { workspace_id: DEFAULT_WORKSPACE_ID, actor_id: admin.id, channel: 'console' };
  expect(await auditRows('project')).toEqual([
    {
      ...actor,
      area: 'platform',
      action: 'project_created',
      target_id: ops.id,
      summary: { name: 'Ops' },
    },
    {
      ...actor,
      area: 'platform',
      action: 'project_deleted',
      target_id: ops.id,
      summary: { name: 'Ops' },
    },
  ]);
  expect(await auditRows('workflow')).toEqual([
    {
      ...actor,
      area: 'workflows',
      action: 'workflow_project_set',
      target_id: 'wf_runaway',
      summary: { project_id: { before: fallback.id, after: ops.id } },
    },
    {
      ...actor,
      area: 'workflows',
      action: 'workflow_project_set',
      target_id: 'wf_runaway',
      summary: { project_id: { before: ops.id, after: fallback.id } },
    },
  ]);
});

it('REQ-448: a workspace admin without an organization role cannot rename the organization', async () => {
  const admin = await signIn('owner');
  const res = await h.app.inject({
    method: 'PATCH',
    url: '/organization',
    headers: admin.headers,
    payload: { name: 'Renamed' },
  });
  expect(res.statusCode).toBe(403);
  const org = await h.app.inject({ url: '/organization', headers: admin.headers });
  expect(org.json()).toEqual({ id: DEFAULT_ORG_ID, name: 'Default organization' });
  const renamed = await h.app.inject({
    method: 'PATCH',
    url: '/workspace',
    headers: admin.headers,
    payload: { name: 'Platform team' },
  });
  expect(renamed.json()).toEqual({
    id: DEFAULT_WORKSPACE_ID,
    org_id: DEFAULT_ORG_ID,
    name: 'Platform team',
  });
});
