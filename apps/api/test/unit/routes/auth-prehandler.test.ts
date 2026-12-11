import { pino } from 'pino';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { API_KEY_SCOPES, ErrorBody, type ApiKeyEnv } from '@relay/contract';
import { buildApi, type RelayFastify, type RouteRegistrar } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { actorOf, recheckOf, type PrincipalCheck } from '../../../src/routes/auth-prehandler.js';
import type { ApiKeyVerifier } from '../../../src/lib/api-key.js';
import type { AccessResolver, MemberAccess } from '../../../src/lib/permissions.js';
import { hashSessionToken, type SessionVerifier } from '../../../src/lib/session-token.js';
import { DatabaseFailureError } from '@relay/engine';
import type { RateHit, RateLimitBuckets, RateScope } from '@relay/platform';
import { createRateLimiter, type RateLimiter } from '../../../src/lib/rate-limiter.js';
import type {
  SecurityEvent,
  SecurityEventFields,
  SecurityEventSink,
} from '../../../src/observability/security-events.js';
import { currentWorkspaceId, setTenancyMode } from '../../../src/tenancy/request-tenant.js';

const TOKEN = 't'.repeat(43);
const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
};
const V1_401 = JSON.stringify({
  error: { code: 'unauthorized', message: 'Missing or invalid bearer token' },
});

interface StoredKey {
  id: string;
  workspaceId: string;
  scopes: string[];
}

function store(
  keys: Map<string, StoredKey>,
): ApiKeyVerifier & { lookups: number; touched: string[] } {
  const env: ApiKeyEnv = 'test';
  const touched: string[] = [];
  const v = {
    env,
    servedWorkspaceId: 'ws_default',
    lookups: 0,
    touched,
    find(hash: Buffer) {
      v.lookups++;
      return Promise.resolve(keys.get(hash.toString('hex')) ?? null);
    },
    touch(id: string) {
      v.touched.push(id);
    },
  };
  return v;
}

/** The last allowed request's principal check, as an open event stream would keep it. */
let lastCheck: PrincipalCheck | undefined;
function takeCheck(): PrincipalCheck {
  if (lastCheck === undefined) throw new Error('no principal check was set');
  return lastCheck;
}

const routes: RouteRegistrar = (app) => {
  app.get('/runs', (req) => {
    lastCheck = recheckOf(req);
    return { actor: actorOf(req) ?? null };
  });
  app.post('/workflows/:workflowId/trigger', () => ({ ok: true }));
  app.post('/approvals/:approvalId/approve', () => ({ ok: true }));
  app.post('/runs/:runId/cancel', () => ({ ok: true }));
  app.post('/bulk-actions/cancel', () => ({ ok: true }));
  app.post('/bulk-actions/:bulkActionId/stop', () => ({ ok: true }));
  app.get('/billing', (req) => {
    lastCheck = recheckOf(req);
    return { ok: true };
  });
  app.get('/ops/flags', () => ({ ok: true }));
  app.get('/not-in-the-table', () => ({ ok: true }));
  app.post('/api-keys', () => ({ ok: true }));
};

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function build(
  env: Record<string, string>,
  apiKeys?: ApiKeyVerifier,
  logger = pino({ level: 'silent' }),
): RelayFastify {
  app = buildApi(loadApiConfig({ ...BASE, ...env }), {
    logger,
    platformRoutes: [routes],
    publicRoutes: [],
    ...(apiKeys === undefined ? {} : { apiKeys }),
  });
  return app;
}

function withKey(scopes: string[], workspaceId = 'ws_default') {
  const minted = mintApiKey('test');
  const keys = new Map([
    [minted.secretSha256.toString('hex'), { id: 'key_00000001', workspaceId, scopes }],
  ]);
  return { key: minted.key, verifier: store(keys) };
}

const bearer = (v: string) => ({ authorization: `Bearer ${v}` });

describe('platform auth', () => {
  it('REQ-212: under graded a valid key is refused with the exact v1 401 and the store is never read', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const api = build({}, verifier);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(401);
    expect(res.body).toBe(V1_401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(verifier.lookups).toBe(0);
    const demo = await api.inject({ method: 'GET', url: '/runs', headers: bearer(TOKEN) });
    expect(JSON.parse(demo.body)).toEqual({ actor: { kind: 'demo_token' } });
  });

  it('REQ-212: under production a scoped key reaches its routes and is stamped as used', async () => {
    const { key, verifier } = withKey(['runs:read', 'runs:write']);
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      actor: {
        kind: 'api_key',
        keyId: 'key_00000001',
        workspaceId: 'ws_default',
        scopes: ['runs:read', 'runs:write'],
      },
    });
    const head = await api.inject({ method: 'HEAD', url: '/runs', headers: bearer(key) });
    expect(head.statusCode).toBe(200);
    const trigger = await api.inject({
      method: 'POST',
      url: '/workflows/wf_1/trigger',
      headers: bearer(key),
    });
    expect(trigger.statusCode).toBe(200);
    expect(verifier.touched).toEqual(['key_00000001', 'key_00000001', 'key_00000001']);
  });

  it('REQ-212: a key without the route scope, or on a route with no scope row, gets 403 forbidden', async () => {
    const { key, verifier } = withKey(['runs:write']);
    const api = build(
      { RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN_DISABLED: 'false' },
      verifier,
    );
    const approve = await api.inject({
      method: 'POST',
      url: '/approvals/apr_1/approve',
      headers: bearer(key),
    });
    expect(approve.statusCode).toBe(403);
    expect(JSON.parse(approve.body)).toEqual({
      error: { code: 'forbidden', message: 'This API key lacks the approvals:decide scope' },
    });
    const read = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(read.statusCode).toBe(403);
    const unlisted = await api.inject({
      method: 'GET',
      url: '/not-in-the-table',
      headers: bearer(key),
    });
    expect(unlisted.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(unlisted.body)).error.message).toBe(
      'API keys can not call this route',
    );
    // The demo token is not scoped; it keeps its v1 reach.
    const demo = await api.inject({
      method: 'GET',
      url: '/not-in-the-table',
      headers: bearer(TOKEN),
    });
    expect(demo.statusCode).toBe(200);
    const flags = await api.inject({ method: 'GET', url: '/ops/flags', headers: bearer(key) });
    expect(flags.statusCode).toBe(200);
  });

  it('REQ-212: junk, a bad checksum and an unknown key all get the v1 401; only a well-formed key costs a lookup', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const tampered = `${key.slice(0, -1)}${key.endsWith('a') ? 'b' : 'a'}`;
    for (const given of ['rly_test_short', tampered, mintApiKey('live').key, 'x'.repeat(43)]) {
      const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(given) });
      expect(res.statusCode, given).toBe(401);
      expect(res.body).toBe(V1_401);
    }
    expect(verifier.lookups).toBe(0);
    const unknown = await api.inject({
      method: 'GET',
      url: '/runs',
      headers: bearer(mintApiKey('test').key),
    });
    expect(unknown.body).toBe(V1_401);
    expect(verifier.lookups).toBe(1);
  });

  it('REQ-212: a key holding every scope still cannot manage keys, so it cannot mint itself more', async () => {
    const { key, verifier } = withKey([...API_KEY_SCOPES]);
    const api = build(
      { RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN_DISABLED: 'false' },
      verifier,
    );
    const mint = await api.inject({ method: 'POST', url: '/api-keys', headers: bearer(key) });
    expect(mint.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(mint.body)).error.code).toBe('forbidden');
    const demo = await api.inject({ method: 'POST', url: '/api-keys', headers: bearer(TOKEN) });
    expect(demo.statusCode).toBe(200);
  });

  it("REQ-212: a key from a workspace this api doesn't serve yet is refused", async () => {
    const { key, verifier } = withKey(['runs:read'], 'ws_other');
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('forbidden');
  });

  it('REQ-212: RELAY_DEMO_TOKEN_DISABLED turns the demo token away and leaves keys working', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const api = build({ RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN_DISABLED: 'true' }, verifier);
    const demo = await api.inject({ method: 'GET', url: '/runs', headers: bearer(TOKEN) });
    expect(demo.statusCode).toBe(401);
    expect(demo.body).toBe(V1_401);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(200);
  });

  it('REQ-212: the access log line names the key id and never the key', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const lines: Record<string, unknown>[] = [];
    const logger = pino(
      { level: 'info' },
      {
        write: (line: string) => {
          lines.push(z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
        },
      },
    );
    const api = build({ RELAY_PROFILE: 'production' }, verifier, logger);
    await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    const done = lines.find((l) => l['msg'] === 'request completed');
    expect(done).toMatchObject({ api_key_id: 'key_00000001' });
    expect(JSON.stringify(lines)).not.toContain(key);
  });

  it("REQ-235: a key's re-check fails once its scope or the key itself is gone", async () => {
    const minted = mintApiKey('test');
    const stored = { id: 'key_00000001', workspaceId: 'ws_default', scopes: ['runs:read'] };
    const keys = new Map([[minted.secretSha256.toString('hex'), stored]]);
    const api = build({ RELAY_PROFILE: 'production' }, store(keys));
    lastCheck = undefined;
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(minted.key) });
    expect(res.statusCode).toBe(200);
    const check = takeCheck();
    expect(await check()).toBe(true);
    stored.scopes = ['runs:write', 'not:a-scope'];
    expect(await check()).toBe(false);
    keys.clear();
    expect(await check()).toBe(false);
  });

  it('REQ-212: keys on without a key store is a build error, not an open door', () => {
    expect(() => build({ RELAY_PROFILE: 'production' })).toThrow(/API key store/);
  });
});

describe('platform auth for sessions (REQ-213)', () => {
  const TOKEN_S = 's'.repeat(43);
  const cookie = { cookie: `__Host-relay_session=${TOKEN_S}`, 'x-relay-csrf': '1' };
  let signedOut = false;
  const sessions: SessionVerifier = {
    find: (hash) =>
      Promise.resolve(
        !signedOut && hash.equals(hashSessionToken(TOKEN_S))
          ? { sessionId: 'ses_1', userId: 'usr_1' }
          : null,
      ),
    touch: () => undefined,
  };

  function resolver(
    member: MemberAccess | null | Error,
    owners: Record<string, string> = {},
  ): AccessResolver & { reads: number; lookups: string[] } {
    const lookups: string[] = [];
    const r = {
      workspaceId: 'ws_default',
      reads: 0,
      lookups,
      accessOf() {
        r.reads += 1;
        return member instanceof Error ? Promise.reject(member) : Promise.resolve(member);
      },
      workflowOf(kind: 'run' | 'approval', id: string) {
        r.lookups.push(`${kind}:${id}`);
        return Promise.resolve(owners[id] ?? null);
      },
    };
    return r;
  }

  function buildWith(
    access: AccessResolver,
    verifier = sessions,
    demoEnabled = false,
  ): RelayFastify {
    app = buildApi(
      loadApiConfig({
        ...BASE,
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_DEMO_TOKEN_DISABLED: String(!demoEnabled),
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [routes],
        publicRoutes: [],
        apiKeys: store(new Map()),
        sessions: verifier,
        access,
      },
    );
    return app;
  }

  const member = (
    role: MemberAccess['role'],
    grants: Record<string, 'editor' | 'approver'> = {},
    caps: Record<string, 'editor' | 'approver' | 'viewer'> = {},
  ) => ({
    role,
    grants: new Map(Object.entries(grants)),
    caps: new Map(Object.entries(caps)),
  });
  const message = (body: string) => ErrorBody.parse(JSON.parse(body)).error.message;

  it('REQ-213: the role decides; a refusal names the role and the action', async () => {
    const access = resolver(member('viewer'));
    const api = buildWith(access);
    const read = await api.inject({ method: 'GET', url: '/runs', headers: cookie });
    expect(read.statusCode).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({
      actor: { kind: 'session', userId: 'usr_1', workspaceId: 'ws_default', role: 'viewer' },
    });
    const write = await api.inject({ method: 'POST', url: '/runs/run_1/cancel', headers: cookie });
    expect(write.statusCode).toBe(403);
    expect(message(write.body)).toBe('The viewer role does not allow runs:cancel');
    // No grant could help, so the run was never looked up.
    expect(access.lookups).toEqual([]);
  });

  it('REQ-213: a non-member is refused every route, reads included', async () => {
    const api = buildWith(resolver(null));
    const res = await api.inject({ method: 'GET', url: '/runs', headers: cookie });
    expect(res.statusCode).toBe(403);
    expect(message(res.body)).toBe('You are not a member of this workspace');
  });

  it('REQ-213: a grant counts on the workflow it names, found from the path', async () => {
    const access = resolver(member('viewer', { wf_a: 'editor' }), { run_a: 'wf_a', run_b: 'wf_b' });
    const api = buildWith(access);
    const post = (url: string) => api.inject({ method: 'POST', url, headers: cookie });
    expect((await post('/workflows/wf_a/trigger')).statusCode).toBe(200);
    expect((await post('/workflows/wf_b/trigger')).statusCode).toBe(403);
    expect((await post('/runs/run_a/cancel')).statusCode).toBe(200);
    expect((await post('/runs/run_b/cancel')).statusCode).toBe(403);
    // An unknown run is refused, not passed on to a 404.
    expect((await post('/runs/run_missing/cancel')).statusCode).toBe(403);
    expect(access.lookups).toEqual(['run:run_a', 'run:run_b', 'run:run_missing']);
    // A workspace-wide action ignores grants.
    expect((await post('/api-keys')).statusCode).toBe(403);
  });

  it("REQ-213: an approval's workflow is looked up only when a grant could decide it", async () => {
    const access = resolver(member('viewer', { wf_a: 'approver' }), { apr_1: 'wf_a' });
    const api = buildWith(access);
    const res = await api.inject({
      method: 'POST',
      url: '/approvals/apr_1/approve',
      headers: cookie,
    });
    expect(res.statusCode).toBe(200);
    expect(access.lookups).toEqual(['approval:apr_1']);
    const approver = resolver(member('approver', { wf_a: 'approver' }));
    const api2 = buildWith(approver);
    await api.close();
    const res2 = await api2.inject({
      method: 'POST',
      url: '/approvals/apr_1/approve',
      headers: cookie,
    });
    expect(res2.statusCode).toBe(200);
    expect(approver.lookups).toEqual([]);
  });

  it('REQ-451: a project grant narrows an editor on the workflows under it, checked from the path', async () => {
    const access = resolver(member('editor', {}, { wf_a: 'viewer' }), {
      run_a: 'wf_a',
      run_b: 'wf_b',
      apr_a: 'wf_a',
    });
    const api = buildWith(access);
    const post = (url: string) => api.inject({ method: 'POST', url, headers: cookie });
    const trigger = await post('/workflows/wf_a/trigger');
    expect(trigger.statusCode).toBe(403);
    expect(message(trigger.body)).toBe('The viewer role does not allow runs:trigger');
    expect((await post('/workflows/wf_b/trigger')).statusCode).toBe(200);
    expect((await post('/runs/run_a/cancel')).statusCode).toBe(403);
    expect((await post('/runs/run_b/cancel')).statusCode).toBe(200);
    expect((await post('/approvals/apr_a/approve')).statusCode).toBe(403);
    // Reads stay open: a cap is never below viewer.
    expect((await api.inject({ method: 'GET', url: '/runs', headers: cookie })).statusCode).toBe(
      200,
    );
  });

  it('REQ-451: an approver cap still decides approvals but no longer triggers', async () => {
    const access = resolver(member('editor', {}, { wf_a: 'approver' }), { apr_a: 'wf_a' });
    const api = buildWith(access);
    const post = (url: string) => api.inject({ method: 'POST', url, headers: cookie });
    expect((await post('/approvals/apr_a/approve')).statusCode).toBe(200);
    expect((await post('/workflows/wf_a/trigger')).statusCode).toBe(403);
  });

  it('REQ-451: a workflow grant beats the project cap on that one workflow', async () => {
    const api = buildWith(resolver(member('editor', { wf_a: 'editor' }, { wf_a: 'viewer' })));
    const res = await api.inject({
      method: 'POST',
      url: '/workflows/wf_a/trigger',
      headers: cookie,
    });
    expect(res.statusCode).toBe(200);
  });

  it('REQ-451: admins and owners are never narrowed', async () => {
    for (const role of ['admin', 'owner'] as const) {
      const access = resolver(member(role, {}, { wf_a: 'viewer' }));
      const api = buildWith(access);
      const res = await api.inject({
        method: 'POST',
        url: '/workflows/wf_a/trigger',
        headers: cookie,
      });
      expect(res.statusCode).toBe(200);
      expect(access.lookups).toEqual([]);
      await api.close();
    }
  });

  it('REQ-451: a narrowed session cannot run a bulk action, which could reach a capped project', async () => {
    const capped = buildWith(resolver(member('editor', {}, { wf_a: 'viewer' })));
    const res = await capped.inject({
      method: 'POST',
      url: '/bulk-actions/cancel',
      headers: cookie,
    });
    expect(res.statusCode).toBe(403);
    // Stopping one is refused too: it could halt a cancel inside the capped project.
    const stop = await capped.inject({
      method: 'POST',
      url: '/bulk-actions/bulk_1/stop',
      headers: cookie,
    });
    expect(stop.statusCode).toBe(403);
    await capped.close();
    // An approver cap doesn't allow cancelling, so it narrows too; a cap that allows it doesn't.
    const editorCap = buildWith(resolver(member('editor', {}, { wf_a: 'editor' })));
    const ok = await editorCap.inject({
      method: 'POST',
      url: '/bulk-actions/cancel',
      headers: cookie,
    });
    expect(ok.statusCode).toBe(200);
  });

  it('REQ-213: a route with no permission row is refused to sessions', async () => {
    const api = buildWith(resolver(member('owner')));
    const res = await api.inject({ method: 'GET', url: '/not-in-the-table', headers: cookie });
    expect(res.statusCode).toBe(403);
    expect(message(res.body)).toBe('Signed-in users can not call this route');
  });

  it('REQ-213: a lost database while reading the role answers 503, never lets the request in', async () => {
    const api = buildWith(resolver(new DatabaseFailureError('down')));
    const res = await api.inject({ method: 'GET', url: '/runs', headers: cookie });
    expect(res.statusCode).toBe(503);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_unavailable');
  });

  it('REQ-213: a lost database while finding a run for a grant answers 503', async () => {
    const access = resolver(member('viewer', { wf_a: 'editor' }));
    access.workflowOf = () => Promise.reject(new DatabaseFailureError('down'));
    const api = buildWith(access);
    const res = await api.inject({ method: 'POST', url: '/runs/run_a/cancel', headers: cookie });
    expect(res.statusCode).toBe(503);
  });

  it('REQ-213: HEAD needs what GET needs', async () => {
    const api = buildWith(resolver(member('viewer')));
    expect((await api.inject({ method: 'HEAD', url: '/runs', headers: cookie })).statusCode).toBe(
      200,
    );
  });

  it('REQ-213: the role is not read before the session and CSRF checks pass', async () => {
    const access = resolver(member('owner'));
    const api = buildWith(access);
    const noCsrf = await api.inject({
      method: 'POST',
      url: '/runs/run_1/cancel',
      headers: { cookie: cookie.cookie },
    });
    expect(noCsrf.statusCode).toBe(403);
    const bad = await api.inject({
      method: 'GET',
      url: '/runs',
      headers: { cookie: '__Host-relay_session=' + 'x'.repeat(43) },
    });
    expect(bad.statusCode).toBe(401);
    expect(access.reads).toBe(0);
  });

  it("REQ-235: a session's re-check follows its membership and ends with the session", async () => {
    let now: MemberAccess | null = member('viewer');
    const access: AccessResolver = {
      workspaceId: 'ws_default',
      accessOf: () => Promise.resolve(now),
      workflowOf: () => Promise.resolve(null),
    };
    const api = buildWith(access);
    lastCheck = undefined;
    const res = await api.inject({ method: 'GET', url: '/runs', headers: cookie });
    expect(res.statusCode).toBe(200);
    const check = takeCheck();
    expect(await check()).toBe(true);
    now = null;
    expect(await check()).toBe(false);
    now = member('viewer');
    signedOut = true;
    try {
      expect(await check()).toBe(false);
    } finally {
      signedOut = false;
    }
  });

  it('REQ-436: a promoted session cannot bypass TOTP through an existing stream or a new request', async () => {
    let role: MemberAccess['role'] = 'viewer';
    let enrolled = false;
    const api = buildWith(
      {
        ...resolver(null),
        accessOf: () => Promise.resolve(member(role)),
      },
      {
        ...sessions,
        requiresTotpEnrolment: (userId, currentRole) =>
          Promise.resolve(userId === 'usr_1' && currentRole === 'admin' && !enrolled),
      },
      true,
    );
    const read = () => api.inject({ method: 'GET', url: '/runs', headers: cookie });
    expect((await read()).statusCode).toBe(200);
    const check = takeCheck();
    role = 'admin';
    expect(await check()).toBe(false);
    const denied = await read();
    expect(denied.statusCode).toBe(403);
    expect(ErrorBody.parse(denied.json()).error.message).toContain('must enrol');
    expect(
      (await api.inject({ method: 'GET', url: '/runs', headers: bearer(TOKEN) })).statusCode,
    ).toBe(200);
    enrolled = true;
    expect(await check()).toBe(true);
    expect((await read()).statusCode).toBe(200);
  });

  describe('multi-mode billing needs the org owner', () => {
    const billing = { ...cookie, 'x-relay-workspace': 'ws_default' };
    type Seen = { event: string; reason?: string }[];

    function buildMultiBilling(access: AccessResolver, seen: Seen = []): RelayFastify {
      app = buildApi(
        loadApiConfig({
          ...BASE,
          RELAY_PROFILE: 'production',
          RELAY_LOCAL_LOGIN: 'true',
          RELAY_DEMO_TOKEN_DISABLED: 'true',
        }),
        {
          logger: pino({ level: 'silent' }),
          platformRoutes: [routes],
          publicRoutes: [],
          apiKeys: store(new Map()),
          sessions,
          access,
          securityEvents: {
            record: (_req, event, fields) => {
              seen.push({ event, ...fields });
            },
          },
        },
      );
      return app;
    }

    it('REQ-771, REQ-733: a resolver without orgRoleOf is refused billing in multi mode', async () => {
      setTenancyMode('multi');
      try {
        const seen: Seen = [];
        const api = buildMultiBilling(resolver(member('owner')), seen);
        const res = await api.inject({ method: 'GET', url: '/billing', headers: billing });
        expect(res.statusCode).toBe(403);
        expect(message(res.body)).toBe('Billing requires a signed-in org owner session');
        expect(seen).toContainEqual({
          event: 'session_forbidden',
          reason: 'org_role:billing:manage',
        });
      } finally {
        setTenancyMode('single');
      }
    });

    it('REQ-771, REQ-733: the re-check fails once the org owner is demoted to admin', async () => {
      setTenancyMode('multi');
      try {
        let orgRole: 'owner' | 'admin' = 'owner';
        const access = {
          ...resolver(member('owner')),
          orgRoleOf: () => Promise.resolve(orgRole),
        };
        const api = buildMultiBilling(access);
        lastCheck = undefined;
        const res = await api.inject({ method: 'GET', url: '/billing', headers: billing });
        expect(res.statusCode).toBe(200);
        const check = takeCheck();
        expect(await check()).toBe(true);
        orgRole = 'admin';
        expect(await check()).toBe(false);
      } finally {
        setTenancyMode('single');
      }
    });
  });

  it('REQ-213: sessions on without an access resolver is a build error, not an open door', () => {
    expect(() =>
      buildApi(loadApiConfig({ ...BASE, RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' }), {
        logger: pino({ level: 'silent' }),
        platformRoutes: [routes],
        publicRoutes: [],
        apiKeys: store(new Map()),
        sessions,
      }),
    ).toThrow(/access resolver/);
  });
});

describe('signed-in request limit in multi mode (REQ-787)', () => {
  const ALICE = 'a'.repeat(43);
  const ALICE_AGAIN = 'b'.repeat(43);
  const BOB = 'c'.repeat(43);
  const owners = new Map([
    [hashSessionToken(ALICE).toString('hex'), { sessionId: 'ses_a1', userId: 'usr_alice' }],
    [hashSessionToken(ALICE_AGAIN).toString('hex'), { sessionId: 'ses_a2', userId: 'usr_alice' }],
    [hashSessionToken(BOB).toString('hex'), { sessionId: 'ses_b1', userId: 'usr_bob' }],
  ]);
  const sessions: SessionVerifier = {
    find: (hash) => Promise.resolve(owners.get(hash.toString('hex')) ?? null),
    touch: () => undefined,
  };
  const access: AccessResolver = {
    workspaceId: 'ws_default',
    accessOf: (userId) =>
      Promise.resolve(
        userId === 'usr_bob' ? null : { role: 'viewer', grants: new Map(), caps: new Map() },
      ),
    workflowOf: () => Promise.resolve(null),
  };
  const headers = (token: string, extra: Record<string, string> = {}) => ({
    cookie: `__Host-relay_session=${token}`,
    'x-relay-workspace': 'ws_default',
    ...extra,
  });

  /** The real limiter over an in-memory fixed window, recording every bucket it counts. */
  function limiter(limit: number): RateLimiter & { checked: string[] } {
    const hits = new Map<string, number>();
    const repo: RateLimitBuckets = {
      hit(scope, id): Promise<RateHit> {
        const key = `${scope}:${id}`;
        const n = (hits.get(key) ?? 0) + 1;
        hits.set(key, n);
        return Promise.resolve({ hits: n, windowLeftSeconds: 42 });
      },
      sweep: () => Promise.resolve(0),
    };
    const checked: string[] = [];
    const inner = createRateLimiter({
      repo,
      policy: {
        windowSeconds: 60,
        limits: { hook_ip: 100, hook_workflow: 100, api_key: 100, session: limit, org: 100 },
      },
      sweepEvery: 0,
    });
    return {
      checked,
      check(scope: RateScope, id: string) {
        checked.push(`${scope}:${id}`);
        return inner.check(scope, id);
      },
    };
  }

  function recorder(): SecurityEventSink & {
    seen: (SecurityEventFields & { event: SecurityEvent })[];
  } {
    const seen: (SecurityEventFields & { event: SecurityEvent })[] = [];
    return {
      seen,
      record: (_req, event, fields) => {
        seen.push({ event, ...fields });
      },
    };
  }

  function buildMulti(
    rateLimiter: RateLimiter | undefined,
    securityEvents?: SecurityEventSink,
  ): RelayFastify {
    app = buildApi(
      loadApiConfig({
        ...BASE,
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [routes],
        publicRoutes: [],
        apiKeys: store(new Map()),
        sessions,
        access,
        ...(rateLimiter === undefined ? {} : { rateLimiter }),
        ...(securityEvents === undefined ? {} : { securityEvents }),
      },
    );
    return app;
  }

  afterEach(() => {
    setTenancyMode('single');
  });

  it('REQ-787: a lost database while counting a signed-in request answers 503, never lets the request in', async () => {
    setTenancyMode('multi');
    const down: RateLimiter = {
      check: () => Promise.reject(new DatabaseFailureError('rate limit check failed')),
    };
    const api = buildMulti(down);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: headers(ALICE) });
    expect(res.statusCode).toBe(503);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_unavailable');
  });

  it('REQ-787: multi mode refuses a signed-in session over its request limit with 429 and Retry-After', async () => {
    setTenancyMode('multi');
    const limits = limiter(3);
    const events = recorder();
    const api = buildMulti(limits, events);
    const read = () => api.inject({ method: 'GET', url: '/runs', headers: headers(ALICE) });
    for (let i = 0; i < 3; i++) expect((await read()).statusCode).toBe(200);
    const res = await read();
    expect(res.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(res.body)).error).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Try again later.',
    });
    expect(res.headers['retry-after']).toBe('42');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(events.seen).toEqual([{ event: 'rate_limited', reason: 'session' }]);
    expect(limits.checked).toEqual(Array<string>(4).fill('session:usr_alice'));
  });

  it("REQ-787: the bucket is the user's, so a second session shares it and another user has their own", async () => {
    setTenancyMode('multi');
    const api = buildMulti(limiter(2));
    const read = (token: string) =>
      api.inject({ method: 'GET', url: '/runs', headers: headers(token) });
    expect((await read(ALICE)).statusCode).toBe(200);
    expect((await read(ALICE_AGAIN)).statusCode).toBe(200);
    expect((await read(ALICE_AGAIN)).statusCode).toBe(429);
    expect((await read(ALICE)).statusCode).toBe(429);
    // Bob is no member here: his own bucket, so he still hears the 404, not Alice's 429.
    expect((await read(BOB)).statusCode).toBe(404);
  });

  it('REQ-787: refused requests still count, and a cookie that finds no session costs no bucket', async () => {
    setTenancyMode('multi');
    const limits = limiter(2);
    const api = buildMulti(limits);
    // No CSRF header on a change: 403, counted.
    const post = await api.inject({
      method: 'POST',
      url: '/runs/run_1/cancel',
      headers: headers(ALICE),
    });
    expect(post.statusCode).toBe(403);
    // A viewer can't cancel: 403 again, counted.
    const cancel = await api.inject({
      method: 'POST',
      url: '/runs/run_1/cancel',
      headers: headers(ALICE, { 'x-relay-csrf': '1' }),
    });
    expect(cancel.statusCode).toBe(403);
    expect(
      (await api.inject({ method: 'GET', url: '/runs', headers: headers(ALICE) })).statusCode,
    ).toBe(429);
    const unknown = await api.inject({
      method: 'GET',
      url: '/runs',
      headers: headers('z'.repeat(43)),
    });
    expect(unknown.statusCode).toBe(401);
    expect(limits.checked).toEqual(Array<string>(3).fill('session:usr_alice'));
  });

  it('REQ-787: single mode leaves signed-in requests unlimited and never counts them', async () => {
    const limits = limiter(1);
    const api = buildMulti(limits);
    for (let i = 0; i < 5; i++) {
      const res = await api.inject({ method: 'GET', url: '/runs', headers: headers(ALICE) });
      expect(res.statusCode).toBe(200);
    }
    expect(limits.checked).toEqual([]);
  });

  it('REQ-787: with RELAY_RATE_LIMITS off there is no limiter, so multi-mode sessions are unlimited', async () => {
    setTenancyMode('multi');
    const api = buildMulti(undefined);
    for (let i = 0; i < 5; i++) {
      const res = await api.inject({ method: 'GET', url: '/runs', headers: headers(ALICE) });
      expect(res.statusCode).toBe(200);
    }
  });
});

describe('org request limit in multi mode (REQ-756)', () => {
  const ALICE = 'd'.repeat(43);
  const BOB = 'e'.repeat(43);
  const ORG_OF: Record<string, string> = { ws_a: 'org_a', ws_a2: 'org_a', ws_b: 'org_b' };
  const owners = new Map([
    [hashSessionToken(ALICE).toString('hex'), { sessionId: 'ses_a', userId: 'usr_alice' }],
    [hashSessionToken(BOB).toString('hex'), { sessionId: 'ses_b', userId: 'usr_bob' }],
  ]);
  const sessions: SessionVerifier = {
    find: (hash) => Promise.resolve(owners.get(hash.toString('hex')) ?? null),
    touch: () => undefined,
  };
  // Alice is a member of org A's workspace; Bob of none.
  const access: AccessResolver = {
    workspaceId: 'ws_a',
    accessOf: (userId) =>
      Promise.resolve(
        userId === 'usr_alice' ? { role: 'viewer', grants: new Map(), caps: new Map() } : null,
      ),
    workflowOf: () => Promise.resolve(null),
  };
  const cookie = (token: string, workspace = 'ws_a') => ({
    cookie: `__Host-relay_session=${token}`,
    'x-relay-workspace': workspace,
  });

  function keyring() {
    const minted = ['key_a1', 'key_a2', 'key_b'].map((id) => ({ id, ...mintApiKey('test') }));
    const homes: Record<string, string> = { key_a1: 'ws_a', key_a2: 'ws_a2', key_b: 'ws_b' };
    const verifier = store(
      new Map(
        minted.map((m) => [
          m.secretSha256.toString('hex'),
          { id: m.id, workspaceId: homes[m.id] ?? '', scopes: ['runs:read'] },
        ]),
      ),
    );
    const key = (id: string) => bearer(minted.find((m) => m.id === id)?.key ?? '');
    return { verifier, key };
  }

  /** The real limiter over an in-memory window, recording each bucket it counts. */
  function limiter(limits: { api_key: number; session: number; org: number }) {
    const hits = new Map<string, number>();
    const checked: string[] = [];
    const inner = createRateLimiter({
      repo: {
        hit(scope, id): Promise<RateHit> {
          const n = (hits.get(`${scope}:${id}`) ?? 0) + 1;
          hits.set(`${scope}:${id}`, n);
          return Promise.resolve({ hits: n, windowLeftSeconds: 17 });
        },
        sweep: () => Promise.resolve(0),
      },
      policy: { windowSeconds: 60, limits: { hook_ip: 100, hook_workflow: 100, ...limits } },
      sweepEvery: 0,
    });
    const wrapped: RateLimiter & { checked: string[] } = {
      checked,
      check(scope: RateScope, id: string) {
        checked.push(`${scope}:${id}`);
        return inner.check(scope, id);
      },
    };
    return wrapped;
  }

  function buildOrg(
    rateLimiter: RateLimiter,
    apiKeys: ApiKeyVerifier,
    securityEvents?: SecurityEventSink,
  ): RelayFastify {
    app = buildApi(
      loadApiConfig({
        ...BASE,
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [routes],
        publicRoutes: [],
        apiKeys,
        sessions,
        access,
        rateLimiter,
        orgOf: () => Promise.resolve(ORG_OF[currentWorkspaceId()] ?? null),
        ...(securityEvents === undefined ? {} : { securityEvents }),
      },
    );
    return app;
  }

  afterEach(() => {
    setTenancyMode('single');
  });

  it("REQ-756: an org's keys and members share one org bucket, and over it is 429 with Retry-After", async () => {
    setTenancyMode('multi');
    const limits = limiter({ api_key: 100, session: 100, org: 3 });
    const events: { event: SecurityEvent; reason?: string }[] = [];
    const { verifier, key } = keyring();
    const api = buildOrg(limits, verifier, {
      record: (_req, event, fields) => {
        events.push({ event, ...fields });
      },
    });
    const get = (headers: Record<string, string>) =>
      api.inject({ method: 'GET', url: '/runs', headers });
    expect((await get(key('key_a1'))).statusCode).toBe(200);
    expect((await get(key('key_a2'))).statusCode).toBe(200);
    expect((await get(cookie(ALICE))).statusCode).toBe(200);
    const res = await get(key('key_a1'));
    expect(res.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('rate_limited');
    expect(res.headers['retry-after']).toBe('17');
    expect(events).toEqual([{ event: 'rate_limited', reason: 'org' }]);
    expect((await get(cookie(ALICE))).statusCode).toBe(429);
    // Another org has its own bucket.
    expect((await get(key('key_b'))).statusCode).toBe(200);
    expect(limits.checked).toEqual([
      'api_key:key_a1',
      'org:org_a',
      'api_key:key_a2',
      'org:org_a',
      'session:usr_alice',
      'org:org_a',
      'api_key:key_a1',
      'org:org_a',
      'session:usr_alice',
      'org:org_a',
      'api_key:key_b',
      'org:org_b',
    ]);
  });

  it("REQ-756: a request its key's or user's own limit refuses doesn't spend the org's allowance", async () => {
    setTenancyMode('multi');
    const limits = limiter({ api_key: 1, session: 1, org: 3 });
    const { verifier, key } = keyring();
    const api = buildOrg(limits, verifier);
    const get = (headers: Record<string, string>) =>
      api.inject({ method: 'GET', url: '/runs', headers });
    expect((await get(key('key_a1'))).statusCode).toBe(200);
    for (let i = 0; i < 3; i++) expect((await get(key('key_a1'))).statusCode).toBe(429);
    expect((await get(cookie(ALICE))).statusCode).toBe(200);
    expect((await get(cookie(ALICE))).statusCode).toBe(429);
    expect((await get(key('key_a2'))).statusCode).toBe(200);
    expect(limits.checked.filter((c) => c.startsWith('org:'))).toEqual(
      Array<string>(3).fill('org:org_a'),
    );
  });

  it("REQ-756: a signed-in non-member naming an org's workspace never counts against that org", async () => {
    setTenancyMode('multi');
    const limits = limiter({ api_key: 100, session: 100, org: 1 });
    const { verifier } = keyring();
    const api = buildOrg(limits, verifier);
    for (let i = 0; i < 3; i++) {
      const res = await api.inject({ method: 'GET', url: '/runs', headers: cookie(BOB) });
      expect(res.statusCode).toBe(404);
    }
    expect(limits.checked).toEqual(Array<string>(3).fill('session:usr_bob'));
    const alice = await api.inject({ method: 'GET', url: '/runs', headers: cookie(ALICE) });
    expect(alice.statusCode).toBe(200);
  });

  it('REQ-756: single mode counts no org bucket, for keys or sessions', async () => {
    const limits = limiter({ api_key: 100, session: 100, org: 1 });
    const minted = mintApiKey('test');
    const single = store(
      new Map([
        [
          minted.secretSha256.toString('hex'),
          { id: 'key_one', workspaceId: 'ws_default', scopes: ['runs:read'] },
        ],
      ]),
    );
    const api = buildOrg(limits, single);
    for (let i = 0; i < 3; i++) {
      const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(minted.key) });
      expect(res.statusCode).toBe(200);
      const signedIn = await api.inject({ method: 'GET', url: '/runs', headers: cookie(ALICE) });
      expect(signedIn.statusCode).toBe(200);
    }
    expect(limits.checked).toEqual(Array<string>(3).fill('api_key:key_one'));
  });
});
