import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  ErrorBody,
  SettingsDocument,
  SettingsImportResult,
  type ApiKeyScope,
  type SettingsImport,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { base32Decode } from '../../support/base32.js';

let h: ApiHarness;
let admin: Record<string, string>;
let key: Record<string, string>;

beforeAll(async () => {
  h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
  admin = await signInAdmin();
  key = await keyWith('settings:manage');
});
afterAll(async () => h.close());
beforeEach(async () => {
  await h.db.deleteFrom('workspace_settings').execute();
  await h.db.deleteFrom('org_settings').execute();
  await h.db.deleteFrom('audit_events').where('target_type', '=', 'setting').execute();
});

async function signInAdmin(): Promise<Record<string, string>> {
  const email = 'settings-import-admin@example.com';
  const password = 'correct horse battery staple';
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
    workspaceRole: 'admin',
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
  expect(login.statusCode, login.body).toBe(200);
  const cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  return { cookie, 'x-relay-csrf': '1' };
}

async function keyWith(scope: ApiKeyScope): Promise<Record<string, string>> {
  const k = mintApiKey('test');
  await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
    id: `key_import_${scope.replace(':', '_')}`,
    name: scope,
    prefix: k.prefix,
    secretSha256: k.secretSha256,
    scopes: [scope],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${k.key}` };
}

const exportDoc = async (headers: Record<string, string>) => {
  const response = await h.app.inject({ method: 'GET', url: '/settings/export', headers });
  expect(response.statusCode, response.body).toBe(200);
  return SettingsDocument.parse(response.json());
};
const importDoc = (body: SettingsImport | Record<string, unknown>, headers = admin) =>
  h.app.inject({ method: 'POST', url: '/settings/import', headers, payload: body });
const put = (name: string, version: number, value: number | null) =>
  h.app.inject({
    method: 'PUT',
    url: `/settings/runtime/${name}`,
    headers: admin,
    payload: { version, value },
  });
const ownValue = async (name: string) =>
  (
    await h.db
      .selectFrom('workspace_settings')
      .select('value')
      .where('key', '=', name)
      .executeTakeFirst()
  )?.value ?? null;

it('REQ-445: export lists every runtime setting, null where the workspace inherits', async () => {
  expect((await put('hook_ip', 0, 120)).statusCode).toBe(200);
  const doc = await exportDoc(key);
  expect(doc).toEqual({
    relay_settings: 1,
    runtime: {
      hook_ip: 120,
      hook_workflow: null,
      api_key: null,
      session_idle_minutes: null,
      session_absolute_hours: null,
      require_totp_for_admins: null,
      publish_requires_review: null,
    },
  });
});

it('REQ-445: a dry run answers the diff and writes nothing; apply writes every change in one go, audited', async () => {
  expect((await put('hook_ip', 0, 120)).statusCode).toBe(200);
  const document = {
    relay_settings: 1 as const,
    runtime: { hook_ip: null, api_key: 77, hook_workflow: null, session_idle_minutes: 20 },
  };
  const dry = await importDoc({ document, apply: false });
  expect(dry.statusCode, dry.body).toBe(200);
  const diff = SettingsImportResult.parse(dry.json());
  expect(diff).toEqual({
    applied: false,
    changes: [
      { key: 'hook_ip', before: 120, after: null, version: 1 },
      { key: 'api_key', before: null, after: 77, version: 0 },
      { key: 'session_idle_minutes', before: null, after: 20, version: 0 },
    ],
    versions: { hook_ip: 1, hook_workflow: 0, api_key: 0, session_idle_minutes: 0 },
  });
  expect(await ownValue('hook_ip')).toBe(120);
  expect(await ownValue('api_key')).toBeNull();

  const applied = await importDoc({ document, apply: true, versions: diff.versions });
  expect(applied.statusCode, applied.body).toBe(200);
  const done = SettingsImportResult.parse(applied.json());
  expect(done.applied).toBe(true);
  expect(done.changes).toEqual(diff.changes);
  expect(done.versions).toMatchObject({ hook_ip: 2, api_key: 1, session_idle_minutes: 1 });
  expect((await exportDoc(key)).runtime).toMatchObject({
    hook_ip: null,
    api_key: 77,
    session_idle_minutes: 20,
  });
  const audit = await h.db
    .selectFrom('audit_events')
    .select(['target_id', 'summary'])
    .where('action', '=', 'setting_changed')
    .where('summary', '@>', { imported: true })
    .orderBy('id')
    .execute();
  expect(audit.map((row) => row.target_id)).toEqual(['hook_ip', 'api_key', 'session_idle_minutes']);

  // Importing what export gives back changes nothing.
  const again = await importDoc({ document: await exportDoc(key), apply: false });
  expect(SettingsImportResult.parse(again.json()).changes).toEqual([]);
});

it('REQ-445: a key whose version moved since the diff is a 409 and nothing lands', async () => {
  const document = { relay_settings: 1 as const, runtime: { hook_ip: 50, api_key: 60 } };
  const diff = SettingsImportResult.parse((await importDoc({ document, apply: false })).json());
  expect((await put('api_key', 0, 61)).statusCode).toBe(200);
  const response = await importDoc({ document, apply: true, versions: diff.versions });
  expect(response.statusCode).toBe(409);
  expect(await ownValue('hook_ip')).toBeNull();
  expect(await ownValue('api_key')).toBe(61);
});

it('REQ-445: an API key cannot import session settings, and a refused write keeps the rest out', async () => {
  const document = {
    relay_settings: 1 as const,
    runtime: { hook_ip: 50, session_idle_minutes: 15 },
  };
  const diff = SettingsImportResult.parse(
    (await importDoc({ document, apply: false }, key)).json(),
  );
  const response = await importDoc({ document, apply: true, versions: diff.versions }, key);
  expect(response.statusCode).toBe(403);
  expect(await ownValue('hook_ip')).toBeNull();
  // An unchanged session value in the document doesn't stop a key importing the limits.
  const own = await exportDoc(key);
  const limitsOnly = await importDoc(
    {
      document: { relay_settings: 1, runtime: { hook_ip: 50, session_idle_minutes: null } },
      apply: true,
      versions: { hook_ip: 0, session_idle_minutes: 0 },
    },
    key,
  );
  expect(own.runtime.session_idle_minutes).toBeNull();
  expect(limitsOnly.statusCode, limitsOnly.body).toBe(200);
  expect(await ownValue('hook_ip')).toBe(50);
});

it('REQ-445: a value the organization binds is refused, and nothing else in the document lands', async () => {
  // Admin TOTP can't be overridden by a workspace, so an org value binds it. It comes after
  // hook_ip in registry order, so hook_ip is written first and must roll back.
  await h.db
    .insertInto('org_settings')
    .values({
      org_id: DEFAULT_ORG_ID,
      key: 'require_totp_for_admins',
      value: JSON.stringify(0),
      version: 1,
      changed_by: 'test',
    })
    .execute();
  const response = await importDoc({
    document: { relay_settings: 1, runtime: { hook_ip: 40, require_totp_for_admins: 1 } },
    apply: true,
    versions: { hook_ip: 0, require_totp_for_admins: 0 },
  });
  expect(response.statusCode).toBe(403);
  expect(await ownValue('hook_ip')).toBeNull();
  expect(await ownValue('require_totp_for_admins')).toBeNull();
});

it('REQ-445: a session pair that ends invalid is refused whole', async () => {
  const document = {
    relay_settings: 1 as const,
    runtime: { hook_ip: 50, session_idle_minutes: 600, session_absolute_hours: 2 },
  };
  const response = await importDoc({
    document,
    apply: true,
    versions: { hook_ip: 0, session_idle_minutes: 0, session_absolute_hours: 0 },
  });
  expect(response.statusCode).toBe(400);
  expect(await ownValue('hook_ip')).toBeNull();
  expect(await ownValue('session_idle_minutes')).toBeNull();
});

it('REQ-445: a bad document, a value out of range or apply without versions is a 400', async () => {
  const bad = [
    { document: { relay_settings: 2, runtime: {} }, apply: false },
    { document: { relay_settings: 1, runtime: { nope: 1 } }, apply: false },
    { document: { relay_settings: 1, runtime: { hook_ip: 'ten' } }, apply: false },
    { document: { relay_settings: 1, runtime: { hook_ip: 0 } }, apply: false },
    { document: { relay_settings: 1, runtime: { hook_ip: 10 } }, apply: true },
  ];
  for (const body of bad) {
    const response = await importDoc(body);
    expect(response.statusCode, JSON.stringify(body)).toBe(400);
    ErrorBody.parse(response.json());
  }
  expect(await ownValue('hook_ip')).toBeNull();
});
