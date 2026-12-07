import { pino } from 'pino';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import type { createSettingsController } from '../../../src/controllers/settings-controller.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { settingsRoutes } from '../../../src/routes/settings-routes.js';

const url = '/settings/runtime/api_key';
const cookie = `__Host-relay_session=${'s'.repeat(43)}`;
const headers = { cookie, 'x-relay-csrf': '1', 'content-type': 'application/json' };
const key = mintApiKey('test');
type SettingsController = ReturnType<typeof createSettingsController>;
const put = vi.fn<SettingsController['put']>().mockResolvedValue({
  status: 200,
  body: {
    key: 'api_key',
    scope: 'workspace',
    value: 50,
    source: 'workspace',
    levels: ['org', 'workspace'],
    workspace_override: true,
    readonly: false,
    version: 1,
    workspace_value: 50,
    changed_by: 'admin',
    changed_at: null,
    org_value: null,
    org_version: 0,
    org_changed_by: null,
    org_changed_at: null,
  },
});

// Answers with the same saved setting the PUT mock returns.
const rollback = vi.fn<SettingsController['rollback']>((...args) => put(...args));
const rollbackSection = vi.fn<SettingsController['rollbackSection']>(() =>
  Promise.resolve({ status: 200, body: [] }),
);

let app: RelayFastify;
beforeEach(() => {
  put.mockClear();
  rollback.mockClear();
  rollbackSection.mockClear();
  app = buildApi(
    loadApiConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://relay:relay@127.0.0.1:1/relay',
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
    }),
    {
      logger: pino({ level: 'silent' }),
      platformRoutes: [
        settingsRoutes({
          list: vi.fn(),
          limits: vi.fn(),
          exportDocument: vi.fn(),
          importDocument: vi.fn(),
          get: vi.fn(),
          put,
          putOrg: vi.fn(),
          history: vi.fn(),
          rollback,
          rollbackSection,
        }),
      ],
      publicRoutes: [],
      apiKeys: {
        env: 'test',
        servedWorkspaceId: 'home',
        find: () =>
          Promise.resolve({ id: 'key_settings', workspaceId: 'home', scopes: ['settings:manage'] }),
        touch: () => undefined,
      },
      sessions: {
        find: () => Promise.resolve({ userId: 'admin', sessionId: 'session' }),
        touch: () => undefined,
      },
      access: {
        workspaceId: 'home',
        accessOf: () => Promise.resolve({ role: 'admin', grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    },
  );
});
afterEach(async () => app.close());

function writeOperation() {
  return app.swagger().paths?.['/settings/runtime/{key}']?.put;
}

it('REQ-430: rejects a settings body over 1 KiB before parsing and documents the 413', async () => {
  const res = await app.inject({ method: 'PUT', url, headers, payload: '{'.repeat(1_025) });
  expect(res.statusCode).toBe(413);
  expect(ErrorBody.parse(res.json()).error).toEqual({
    code: 'payload_too_large',
    message: 'Body is over the 1 KiB limit',
  });
  expect(put).not.toHaveBeenCalled();
  expect(writeOperation()?.responses['413']).toBeDefined();
});

it('REQ-430, REQ-446: documents and enforces the CSRF header for session writes', async () => {
  await app.ready();
  expect(writeOperation()?.description).toContain('Cookie sessions require x-relay-csrf: 1.');
  const payload = { value: 50, version: 0 };
  const forbidden = await app.inject({ method: 'PUT', url, headers: { cookie }, payload });
  expect(forbidden.statusCode).toBe(403);
  expect(put).not.toHaveBeenCalled();
  const allowed = await app.inject({ method: 'PUT', url, headers, payload });
  expect(allowed.statusCode).toBe(200);
  expect(put).toHaveBeenCalledOnce();
});

it('REQ-446: a scoped bearer write skips CSRF even if a session cookie is sent', async () => {
  const res = await app.inject({
    method: 'PUT',
    url,
    headers: { authorization: `Bearer ${key.key}`, cookie },
    payload: { value: 50, version: 0 },
  });
  expect(res.statusCode).toBe(200);
  expect(writeOperation()?.security).toEqual([{ session: [] }, { bearer: [] }]);
  expect(put).toHaveBeenCalledWith(
    'api_key',
    { value: 50, version: 0 },
    expect.objectContaining({ kind: 'api_key', keyId: 'key_settings' }),
    expect.anything(),
    expect.anything(),
  );
});

it('REQ-444: a rollback is a CSRF-checked write, and the section route is not read as a key', async () => {
  const payload = { to_version: 1, version: 2 };
  const target = `${url}/rollback`;
  const forbidden = await app.inject({ method: 'POST', url: target, headers: { cookie }, payload });
  expect(forbidden.statusCode).toBe(403);
  expect(rollback).not.toHaveBeenCalled();
  const allowed = await app.inject({ method: 'POST', url: target, headers, payload });
  expect(allowed.statusCode).toBe(200);
  expect(rollback).toHaveBeenCalledWith(
    'api_key',
    payload,
    expect.anything(),
    expect.anything(),
    expect.anything(),
  );
  const unknown = await app.inject({
    method: 'POST',
    url: '/settings/runtime/profile/rollback',
    headers,
    payload,
  });
  expect(unknown.statusCode).toBe(400);
  const section = {
    section: 'limits',
    before: '2026-12-05T10:00:00Z',
    versions: { api_key: 1, hook_ip: 0, hook_workflow: 0 },
  };
  const all = await app.inject({
    method: 'POST',
    url: '/settings/runtime/rollback',
    headers,
    payload: section,
  });
  expect(all.statusCode).toBe(200);
  expect(rollbackSection).toHaveBeenCalledWith(
    section,
    expect.anything(),
    expect.anything(),
    expect.anything(),
  );
  expect(rollback).toHaveBeenCalledOnce();
  const paths = app.swagger().paths ?? {};
  expect(paths['/settings/runtime/rollback']?.post?.description).toContain('x-relay-csrf: 1');
  expect(paths['/settings/runtime/{key}/history']?.get).toBeDefined();
});
