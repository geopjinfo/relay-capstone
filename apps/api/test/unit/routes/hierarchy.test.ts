import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceRole } from '@relay/contract';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import type { WorkflowController } from '../../../src/controllers/workflow-controller.js';
import { createHierarchyController } from '../../../src/controllers/hierarchy-controller.js';
import { hierarchyRoutes } from '../../../src/routes/hierarchy-routes.js';
import {
  createHierarchyService,
  type HierarchyRepos,
} from '../../../src/services/hierarchy-service.js';
import { workflowRoutes } from '../../../src/routes/workflow-routes.js';
import { mintApiKey } from '../../../src/lib/api-key.js';

const key = mintApiKey('test').key;
const cookie = `__Host-relay_session=${'s'.repeat(43)}`;
const name = 'Delivery';
const project = {
  id: 'prj_delivery',
  workspace_id: 'ws_default',
  name,
  parent_id: null,
  is_default: false,
};
const organization = vi.fn().mockResolvedValue({ id: 'org_default', name: 'Default organization' });
const workspace = vi
  .fn()
  .mockResolvedValue({ id: 'ws_default', org_id: 'org_default', name: 'Default workspace' });
const renameOrganization = vi.fn().mockResolvedValue(undefined);
const renameWorkspace = vi.fn().mockResolvedValue({
  before: 'Default workspace',
  after: { id: 'ws_default', org_id: 'org_default', name },
});
const renameProject = vi.fn().mockResolvedValue({ before: 'Old', after: project });
const deleteProject = vi.fn().mockResolvedValue({ kind: 'occupied' });
const assignProject = vi.fn().mockResolvedValue(undefined);
const append = vi.fn().mockResolvedValue(undefined);
const transactions = vi.fn<(workspaceId: string) => void>();
const projects = vi.fn().mockResolvedValue([project]);
const createProject = vi.fn().mockResolvedValue({ kind: 'created', project });
const moveProject = vi.fn().mockResolvedValue({
  kind: 'moved',
  before: null,
  after: { ...project, parent_id: 'prj_parent' },
});
const projectGrants = vi
  .fn()
  .mockResolvedValue([{ userId: 'usr_editor', email: 'editor@example.com', role: 'viewer' }]);
const setProjectGrant = vi.fn().mockResolvedValue({ outcome: 'set', previous: null });
const removeProjectGrant = vi.fn().mockResolvedValue({ outcome: 'removed', role: 'viewer' });
const list = vi.fn<WorkflowController['list']>().mockResolvedValue({ status: 200, body: [] });
const listPage = vi.fn<WorkflowController['listPage']>().mockResolvedValue({
  status: 200,
  body: { workflows: [], next_cursor: null },
});
const config = (env: Record<string, string> = {}) =>
  loadApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://relay:relay@127.0.0.1:1/relay',
    RELAY_PROFILE: 'production',
    RELAY_LOCAL_LOGIN: 'true',
    RELAY_API_KEYS: 'true',
    RELAY_DEMO_TOKEN: 't'.repeat(43),
    RELAY_DEMO_TOKEN_DISABLED: 'false',
    ...env,
  });

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
  vi.clearAllMocks();
});

function build(role: WorkspaceRole, enabled = true) {
  const repos: HierarchyRepos = {
    hierarchy: {
      organization,
      workspace,
      projects,
      renameOrganization,
      renameWorkspace,
      createProject,
      moveProject,
      renameProject,
      deleteProject,
      assignProject,
    },
    audit: { append },
    access: { projectGrants, setProjectGrant, removeProjectGrant },
  };
  const controller = createHierarchyController(
    createHierarchyService({
      uow: (workspaceId) => ({
        transaction: (fn) => {
          transactions(workspaceId);
          return fn(repos);
        },
      }),
    }),
  );
  const settings = config(enabled ? { RELAY_WORKSPACE_PROJECTS: 'true' } : {});
  app = buildApi(settings, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [
      hierarchyRoutes(controller, settings),
      workflowRoutes(
        {
          list,
          listPage,
          get: vi.fn(),
          discover: vi.fn(),
          create: vi.fn(),
          update: vi.fn(),
          publish: vi.fn(),
          validate: vi.fn(),
        },
        enabled,
      ),
    ],
    publicRoutes: [],
    apiKeys: {
      env: 'test',
      servedWorkspaceId: 'ws_default',
      find: () =>
        Promise.resolve({ id: 'key_test', workspaceId: 'ws_default', scopes: ['workflows:read'] }),
      touch: () => undefined,
    },
    sessions: {
      find: () => Promise.resolve({ userId: 'usr_test', sessionId: 'ses_test' }),
      touch: () => undefined,
    },
    access: {
      workspaceId: 'ws_default',
      accessOf: () => Promise.resolve({ role, grants: new Map(), caps: new Map() }),
      workflowOf: () => Promise.resolve(null),
    },
  });
  return app;
}

it('REQ-448: the production flag defaults off and graded rejects enabling it', async () => {
  const api = build('owner', false);
  expect((await api.inject({ url: '/projects', headers: { cookie } })).statusCode).toBe(404);
  expect(
    (await api.inject({ url: '/workflows?project_id=prj_delivery', headers: { cookie } })).json(),
  ).toEqual([]);
  expect(list).toHaveBeenCalledExactlyOnceWith();
  expect(() =>
    config({
      RELAY_PROFILE: 'graded',
      RELAY_LOCAL_LOGIN: 'false',
      RELAY_API_KEYS: 'false',
      RELAY_WORKSPACE_PROJECTS: 'true',
    }),
  ).toThrow(/RELAY_WORKSPACE_PROJECTS/);
  await api.ready();
  expect(api.swagger().paths?.['/workflows']?.get?.parameters).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'project_id' })]),
  );
});

it('REQ-448: viewers can read projects and neither a key nor the demo token can read them', async () => {
  const api = build('viewer');
  expect((await api.inject({ url: '/projects', headers: { cookie } })).json()).toEqual({
    projects: [project],
  });
  expect((await api.inject({ url: '/projects' })).statusCode).toBe(401);
  for (const bearer of [key, 't'.repeat(43)]) {
    expect(
      (await api.inject({ url: '/projects', headers: { authorization: `Bearer ${bearer}` } }))
        .statusCode,
    ).toBe(403);
  }
  expect(projects).toHaveBeenCalledOnce();
});

it('REQ-448: a viewer cannot manage projects even with a CSRF header', async () => {
  const api = build('viewer');
  expect(
    (
      await api.inject({
        method: 'POST',
        url: '/projects',
        headers: { cookie, 'x-relay-csrf': '1' },
        payload: { name },
      })
    ).statusCode,
  ).toBe(403);
  expect(createProject).not.toHaveBeenCalled();
});

it('REQ-448: a project write validates the body and requires CSRF even for an admin', async () => {
  const api = build('admin');
  const req = { method: 'POST', url: '/projects' } as const;
  expect((await api.inject({ ...req, headers: { cookie }, payload: { name } })).statusCode).toBe(
    403,
  );
  const headers = { cookie, 'x-relay-csrf': '1' };
  expect(
    (await api.inject({ ...req, headers, payload: { name, workspace_id: 'ws_other' } })).statusCode,
  ).toBe(400);
  const result = await api.inject({ ...req, headers, payload: { name } });
  expect(result.statusCode).toBe(201);
  expect(result.json()).toEqual(project);
  expect(createProject).toHaveBeenCalledExactlyOnceWith(name, undefined);
});

it('REQ-448: project filters require sessions and preserve the paged and unpaged workflow replies', async () => {
  const api = build('viewer');
  const url = '/workflows?project_id=prj_delivery';
  for (const bearer of [key, 't'.repeat(43)]) {
    expect(
      (await api.inject({ url, headers: { authorization: `Bearer ${bearer}` } })).statusCode,
    ).toBe(403);
  }
  expect(
    (await api.inject({ url: '/workflows?project_id=other', headers: { cookie } })).statusCode,
  ).toBe(400);
  expect((await api.inject({ url, headers: { cookie } })).json()).toEqual([]);
  expect(list).toHaveBeenCalledExactlyOnceWith('prj_delivery');
  expect((await api.inject({ url: `${url}&limit=1`, headers: { cookie } })).json()).toEqual({
    workflows: [],
    next_cursor: null,
  });
  expect(listPage).toHaveBeenCalledExactlyOnceWith({ limit: 1, projectId: 'prj_delivery' });
  expect(
    (await api.inject({ url: '/workflows', headers: { authorization: `Bearer ${key}` } }))
      .statusCode,
  ).toBe(200);
  expect(list).toHaveBeenLastCalledWith();
});

it('REQ-448: an admin can rename the active workspace and a project in it', async () => {
  const api = build('admin');
  const headers = { cookie, 'x-relay-csrf': '1' };
  const patch = { method: 'PATCH', headers, payload: { name: ` ${name} ` } } as const;
  const renamed = await api.inject({ ...patch, url: '/workspace' });
  expect(renamed.statusCode).toBe(200);
  expect(renamed.json()).toEqual({ id: 'ws_default', org_id: 'org_default', name });
  expect(renameWorkspace).toHaveBeenCalledExactlyOnceWith(name);

  const url = `/projects/${project.id}`;
  const updated = await api.inject({ ...patch, url });
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toEqual(project);
  expect(renameProject).toHaveBeenCalledExactlyOnceWith(project.id, name);
  renameProject.mockResolvedValueOnce(undefined);
  expect((await api.inject({ ...patch, url })).statusCode).toBe(404);
});

it('REQ-448: sessions read their active workspace and organization and org renames require org membership', async () => {
  const api = build('admin');
  const headers = { cookie, 'x-relay-csrf': '1' };
  expect((await api.inject({ url: '/workspace', headers })).json()).toEqual({
    id: 'ws_default',
    org_id: 'org_default',
    name: 'Default workspace',
  });
  expect((await api.inject({ url: '/organization', headers })).json()).toEqual({
    id: 'org_default',
    name: 'Default organization',
  });
  const rename = { method: 'PATCH', url: '/organization', headers, payload: { name } } as const;
  expect((await api.inject(rename)).statusCode).toBe(403);
  expect(renameOrganization).toHaveBeenCalledExactlyOnceWith(name, 'usr_test');
  renameOrganization.mockResolvedValueOnce({
    before: 'Default organization',
    after: { id: 'org_default', name },
  });
  expect((await api.inject(rename)).json()).toEqual({ id: 'org_default', name });
});

it('REQ-448: occupied and default projects yield 409 and foreign assignment yields 404', async () => {
  const api = build('owner');
  const headers = { cookie, 'x-relay-csrf': '1' };
  const remove = { method: 'DELETE', url: '/projects/prj_delivery', headers } as const;
  expect((await api.inject(remove)).statusCode).toBe(409);
  deleteProject.mockResolvedValueOnce({ kind: 'default' });
  expect((await api.inject(remove)).statusCode).toBe(409);
  deleteProject.mockResolvedValueOnce({ kind: 'missing' });
  expect((await api.inject(remove)).statusCode).toBe(404);
  expect(append).not.toHaveBeenCalled();
  deleteProject.mockResolvedValueOnce({ kind: 'deleted', name });
  expect((await api.inject(remove)).statusCode).toBe(204);
  const assign = {
    method: 'PUT',
    url: '/workflows/wf_example/project',
    headers,
    payload: { project_id: project.id },
  } as const;
  expect((await api.inject(assign)).statusCode).toBe(404);
  assignProject.mockResolvedValueOnce({ before: 'prj_default' });
  expect((await api.inject(assign)).statusCode).toBe(204);
  expect(assignProject).toHaveBeenLastCalledWith('wf_example', project.id);
});

it('REQ-448: every hierarchy write appends one audit row as the session user in its workspace', async () => {
  const api = build('owner');
  const headers = { cookie, 'x-relay-csrf': '1' };
  const source = { actorType: 'user', actorId: 'usr_test', channel: 'console', outcome: 'success' };
  renameOrganization.mockResolvedValueOnce({
    before: 'Default organization',
    after: { id: 'org_default', name },
  });
  deleteProject.mockResolvedValueOnce({ kind: 'deleted', name });
  assignProject.mockResolvedValueOnce({ before: 'prj_default' });
  const writes = [
    { method: 'PATCH', url: '/organization', payload: { name } },
    { method: 'PATCH', url: '/workspace', payload: { name } },
    { method: 'POST', url: '/projects', payload: { name } },
    { method: 'PATCH', url: `/projects/${project.id}`, payload: { name } },
    { method: 'DELETE', url: `/projects/${project.id}` },
    { method: 'PUT', url: '/workflows/wf_example/project', payload: { project_id: project.id } },
  ] as const;
  for (const write of writes) {
    expect((await api.inject({ ...write, headers })).statusCode).toBeLessThan(300);
  }
  const renamed = (before: string) => ({ name: { before, after: name } });
  expect(append.mock.calls.map(([row]: unknown[]) => row)).toEqual([
    expect.objectContaining({
      ...source,
      area: 'platform',
      action: 'organization_renamed',
      targetType: 'organization',
      targetId: 'org_default',
      summary: renamed('Default organization'),
    }),
    expect.objectContaining({
      ...source,
      action: 'workspace_renamed',
      targetId: 'ws_default',
      summary: renamed('Default workspace'),
    }),
    expect.objectContaining({
      ...source,
      action: 'project_created',
      targetType: 'project',
      targetId: project.id,
      summary: { name },
    }),
    expect.objectContaining({ ...source, action: 'project_renamed', summary: renamed('Old') }),
    expect.objectContaining({ ...source, action: 'project_deleted', summary: { name } }),
    expect.objectContaining({
      ...source,
      area: 'workflows',
      action: 'workflow_project_set',
      targetType: 'workflow',
      targetId: 'wf_example',
      summary: { project_id: { before: 'prj_default', after: project.id } },
    }),
  ]);
  expect(new Set(transactions.mock.calls.map(([id]) => id))).toEqual(new Set(['ws_default']));
});

it('REQ-448: refused and missing hierarchy writes leave no audit row', async () => {
  const api = build('owner');
  const headers = { cookie, 'x-relay-csrf': '1' };
  renameWorkspace.mockResolvedValueOnce(undefined);
  renameProject.mockResolvedValueOnce(undefined);
  const refused = [
    { method: 'PATCH', url: '/organization', payload: { name }, status: 403 },
    { method: 'PATCH', url: '/workspace', payload: { name }, status: 404 },
    { method: 'PATCH', url: `/projects/${project.id}`, payload: { name }, status: 404 },
    { method: 'DELETE', url: `/projects/${project.id}`, status: 409 },
    {
      method: 'PUT',
      url: '/workflows/wf_example/project',
      payload: { project_id: project.id },
      status: 404,
    },
  ] as const;
  for (const { status, ...write } of refused) {
    expect((await api.inject({ ...write, headers })).statusCode).toBe(status);
  }
  expect(append).not.toHaveBeenCalled();
});

describe('REQ-451: nested projects', () => {
  const headers = { cookie, 'x-relay-csrf': '1' };
  const url = `/projects/${project.id}`;

  it('REQ-451: a project is created under a parent and every parent refusal maps to its status', async () => {
    const api = build('admin');
    const post = { method: 'POST', url: '/projects', headers } as const;
    const child = { ...project, parent_id: 'prj_parent' };
    createProject.mockResolvedValueOnce({ kind: 'created', project: child });
    const made = await api.inject({ ...post, payload: { name, parent_id: 'prj_parent' } });
    expect([made.statusCode, made.json()]).toEqual([201, child]);
    expect(createProject).toHaveBeenLastCalledWith(name, 'prj_parent');
    expect(append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'project_created',
        summary: { name, parent_id: 'prj_parent' },
      }),
    );
    for (const [kind, status, code] of [
      ['missing_parent', 404, 'not_found'],
      ['cycle', 409, 'project_move_invalid'],
      ['too_deep', 409, 'project_move_invalid'],
    ] as const) {
      createProject.mockResolvedValueOnce({ kind });
      const res = await api.inject({ ...post, payload: { name, parent_id: 'prj_parent' } });
      expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([
        status,
        code,
      ]);
    }
    expect(append).toHaveBeenCalledOnce();
  });

  it('REQ-451: a move alone, a rename alone and both at once are each audited on their own', async () => {
    const api = build('admin');
    const patch = (payload: object) => api.inject({ method: 'PATCH', url, headers, payload });
    const moved = await patch({ parent_id: 'prj_parent' });
    expect(moved.statusCode).toBe(200);
    expect(moveProject).toHaveBeenLastCalledWith(project.id, 'prj_parent');
    expect(renameProject).not.toHaveBeenCalled();
    expect(append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'project_moved',
        targetId: project.id,
        summary: { parent_id: { before: null, after: 'prj_parent' } },
      }),
    );
    expect((await patch({ parent_id: null })).statusCode).toBe(200);
    expect(moveProject).toHaveBeenLastCalledWith(project.id, null);
    append.mockClear();
    expect((await patch({ name, parent_id: 'prj_parent' })).statusCode).toBe(200);
    expect(append.mock.calls).toEqual([
      [expect.objectContaining({ action: 'project_moved' })],
      [expect.objectContaining({ action: 'project_renamed' })],
    ]);
  });

  it('REQ-451: a move to where the project already is writes no audit row', async () => {
    const api = build('admin');
    moveProject.mockResolvedValueOnce({ kind: 'unchanged', project });
    const res = await api.inject({ method: 'PATCH', url, headers, payload: { parent_id: null } });
    expect([res.statusCode, res.json()]).toEqual([200, project]);
    expect(append).not.toHaveBeenCalled();
  });

  it('REQ-451: an empty update, a bad parent id and refused moves change nothing', async () => {
    const api = build('admin');
    const patch = (payload: object) => api.inject({ method: 'PATCH', url, headers, payload });
    expect((await patch({})).statusCode).toBe(400);
    expect((await patch({ parent_id: 'not-a-project' })).statusCode).toBe(400);
    for (const [kind, status] of [
      ['missing', 404],
      ['default', 409],
      ['missing_parent', 404],
      ['cycle', 409],
      ['too_deep', 409],
    ] as const) {
      moveProject.mockResolvedValueOnce({ kind });
      expect((await patch({ name, parent_id: 'prj_parent' })).statusCode).toBe(status);
    }
    expect(renameProject).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('REQ-451: a viewer cannot move a project, and a move needs the CSRF header', async () => {
    const payload = { parent_id: 'prj_parent' };
    expect(
      (await build('viewer').inject({ method: 'PATCH', url, headers, payload })).statusCode,
    ).toBe(403);
    await app?.close();
    expect(
      (await build('admin').inject({ method: 'PATCH', url, headers: { cookie }, payload }))
        .statusCode,
    ).toBe(403);
    expect(moveProject).not.toHaveBeenCalled();
  });

  it('REQ-451: a project with nested projects is not deletable', async () => {
    const api = build('owner');
    deleteProject.mockResolvedValueOnce({ kind: 'has_children' });
    const res = await api.inject({ method: 'DELETE', url, headers });
    expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([
      409,
      'project_not_deletable',
    ]);
  });

  it('REQ-451: the workflow list takes include_subprojects only with a project', async () => {
    const api = build('viewer');
    const base = '/workflows?project_id=prj_delivery&include_subprojects=true';
    expect((await api.inject({ url: base, headers: { cookie } })).statusCode).toBe(200);
    expect(list).toHaveBeenLastCalledWith('prj_delivery', true);
    await api.inject({ url: `${base}&limit=5`, headers: { cookie } });
    expect(listPage).toHaveBeenLastCalledWith({
      limit: 5,
      projectId: 'prj_delivery',
      withSubprojects: true,
    });
    await api.inject({
      url: '/workflows?project_id=prj_delivery&include_subprojects=false',
      headers: { cookie },
    });
    expect(list).toHaveBeenLastCalledWith('prj_delivery');
    expect(
      (await api.inject({ url: '/workflows?include_subprojects=yes', headers: { cookie } }))
        .statusCode,
    ).toBe(400);
  });
});

describe('REQ-451: project grants', () => {
  const url = '/projects/prj_delivery/grants/usr_editor';
  const headers = { cookie, 'x-relay-csrf': '1' };

  it('REQ-451: an admin narrows a member in a project, audited with the old and new role', async () => {
    const api = build('admin');
    const res = await api.inject({ method: 'PUT', url, headers, payload: { role: 'viewer' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      user_id: 'usr_editor',
      email: 'editor@example.com',
      role: 'viewer',
    });
    expect(setProjectGrant).toHaveBeenCalledWith(
      'usr_editor',
      'prj_delivery',
      'viewer',
      'usr_test',
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        area: 'members',
        action: 'project_grant_set',
        targetId: 'prj_delivery',
        summary: { user_id: 'usr_editor', role: { before: null, after: 'viewer' } },
      }),
    );
    const listed = await api.inject({ url: '/projects/prj_delivery/grants', headers: { cookie } });
    expect(listed.json()).toEqual({
      grants: [{ user_id: 'usr_editor', email: 'editor@example.com', role: 'viewer' }],
    });
  });

  it('REQ-451: a grant on an admin or owner is refused; missing members and projects are 404', async () => {
    const api = build('owner');
    setProjectGrant.mockResolvedValueOnce({ outcome: 'privileged', previous: null });
    const privileged = await api.inject({
      method: 'PUT',
      url,
      headers,
      payload: { role: 'viewer' },
    });
    expect([
      privileged.statusCode,
      privileged.json<{ error: { code: string } }>().error.code,
    ]).toEqual([409, 'project_grant_invalid']);
    setProjectGrant.mockResolvedValueOnce({ outcome: 'not_member', previous: null });
    expect(
      (await api.inject({ method: 'PUT', url, headers, payload: { role: 'viewer' } })).statusCode,
    ).toBe(404);
    setProjectGrant.mockResolvedValueOnce({ outcome: 'no_project', previous: null });
    expect(
      (await api.inject({ method: 'PUT', url, headers, payload: { role: 'viewer' } })).statusCode,
    ).toBe(404);
    // A grant can't name a role above editor.
    expect(
      (await api.inject({ method: 'PUT', url, headers, payload: { role: 'admin' } })).statusCode,
    ).toBe(400);
    expect(append).not.toHaveBeenCalled();
  });

  it('REQ-451: setting the role a member already has writes no audit row', async () => {
    const api = build('admin');
    setProjectGrant.mockResolvedValueOnce({ outcome: 'unchanged', previous: 'viewer' });
    const res = await api.inject({ method: 'PUT', url, headers, payload: { role: 'viewer' } });
    expect(res.statusCode).toBe(200);
    expect(append).not.toHaveBeenCalled();
    setProjectGrant.mockResolvedValueOnce({ outcome: 'not_admin', previous: null });
    expect(
      (await api.inject({ method: 'PUT', url, headers, payload: { role: 'viewer' } })).statusCode,
    ).toBe(403);
  });

  it('REQ-451: removing a grant is audited; removing a missing one is 404', async () => {
    const api = build('admin');
    expect((await api.inject({ method: 'DELETE', url, headers })).statusCode).toBe(204);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'project_grant_removed',
        summary: { user_id: 'usr_editor', role: 'viewer' },
      }),
    );
    removeProjectGrant.mockResolvedValueOnce({ outcome: 'missing', role: null });
    expect((await api.inject({ method: 'DELETE', url, headers })).statusCode).toBe(404);
    removeProjectGrant.mockResolvedValueOnce({ outcome: 'not_admin', role: null });
    expect((await api.inject({ method: 'DELETE', url, headers })).statusCode).toBe(403);
  });

  it('REQ-451: only admins and owners manage grants, and only with a session', async () => {
    const editor = build('editor');
    expect(
      (await editor.inject({ method: 'PUT', url, headers, payload: { role: 'viewer' } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await editor.inject({ url: '/projects/prj_delivery/grants', headers: { cookie } }))
        .statusCode,
    ).toBe(403);
    await app?.close();
    const off = build('owner', false);
    expect(
      (await off.inject({ url: '/projects/prj_delivery/grants', headers: { cookie } })).statusCode,
    ).toBe(404);
    expect(setProjectGrant).not.toHaveBeenCalled();
  });
});
