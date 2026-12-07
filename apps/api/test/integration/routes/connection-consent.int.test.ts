import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Connection, ConnectionConsentStart } from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createLogger } from '../../../src/observability/logger.js';
import type { CodeExchange } from '../../../src/services/connection-consent-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-466 part two, D-1345: the consent flow end to end, with the provider's token endpoint
// replaced by a fake exchange so the test sees exactly what the api sends it.
const KEK = Buffer.alloc(32, 7);
const PUBLIC = 'https://relay.example.test';
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_SECRETS: 'true',
  RELAY_CONNECTIONS: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_SECRETS_KEK: KEK.toString('base64'),
  RELAY_PUBLIC_URL: `${PUBLIC}/`,
};
const CONFIG = {
  authorize_url: 'https://auth.example.test/oauth/authorize',
  token_url: 'https://auth.example.test/oauth/token',
  client_id: 'relay',
  scope: 'mail.send offline_access',
};
const CALLBACK = '/connections/oauth/callback';

let h: ApiHarness;
let session: Record<string, string>;
let userId: string;
const logLines: string[] = [];
const exchanged: Parameters<CodeExchange>[] = [];
let answer: Awaited<ReturnType<CodeExchange>> = {
  kind: 'tokens',
  accessToken: 'at_never-print-this',
  expiresInSeconds: 3_600,
  refreshToken: 'rt_never-print-this',
};

function put(name: string, type = 'oauth2_authorization_code', config: object = CONFIG) {
  return h.app.inject({
    method: 'PUT',
    url: `/connections/${name}`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({
      type,
      config,
      secrets: type === 'bearer' ? { token: 't' } : { client_secret: 'cs_never-print-this' },
      allowed_origins: ['https://graph.example.test'],
    }),
  });
}

/** Starts a consent as the console does; the flow cookie and the provider URL. */
async function start(name: string) {
  const res = await h.app.inject({
    method: 'POST',
    url: `/connections/${name}/consent`,
    headers: session,
  });
  expect(res.statusCode, res.body).toBe(200);
  const setCookie = res.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie) ?? '';
  const url = new URL(ConnectionConsentStart.parse(JSON.parse(res.body)).authorize_url);
  return { url, cookie: cookie.split(';')[0] ?? '' };
}

function callback(cookie: string, query: string) {
  return h.app.inject({
    method: 'GET',
    url: `${CALLBACK}?${query}`,
    headers: { ...session, cookie: `${session['cookie'] ?? ''}; ${cookie}` },
  });
}

async function connection(name: string) {
  const res = await h.app.inject({ method: 'GET', url: `/connections/${name}`, headers: AUTH });
  return Connection.parse(JSON.parse(res.body));
}

async function grantRow(name: string) {
  const res = await h.tdb.pool.query<{ t: string | null; status: string }>(
    `SELECT status, concat(encode(access_ciphertext, 'escape'), encode(refresh_ciphertext, 'escape')) AS t
     FROM connection_grants WHERE name = $1`,
    [name],
  );
  return res.rows[0];
}

beforeAll(async () => {
  h = await startApi({
    env: ENV,
    logger: createLogger({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    connectionCodeExchange: (...args) => {
      exchanged.push(args);
      return Promise.resolve(answer);
    },
  });
  const users = createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  });
  const made = await users.createSsoOnly({
    email: 'consent@example.com',
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'owner',
    workspaceId: DEFAULT_SCOPE.workspaceId,
    workspaceRole: 'owner',
  });
  if (!made.ok) throw new Error(made.error.message);
  userId = made.value.userId;
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: 'ses_consent',
    tokenSha256: hashSessionToken(minted.token),
    userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 600_000),
    userAgent: null,
  });
  session = { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
});
afterAll(async () => {
  await h.close();
});

describe('OAuth2 consent (REQ-466 part two)', () => {
  it('REQ-466: start answers the provider URL with state and an S256 challenge, and sets the flow cookie', async () => {
    expect((await put('MAIL')).statusCode).toBe(201);
    expect((await connection('MAIL')).consent).toEqual({ status: 'none' });
    const { url, cookie } = await start('MAIL');
    expect(url.origin + url.pathname).toBe(CONFIG.authorize_url);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toMatchObject({
      response_type: 'code',
      client_id: 'relay',
      redirect_uri: `${PUBLIC}${CALLBACK}`,
      scope: CONFIG.scope,
      code_challenge_method: 'S256',
    });
    const [state, verifier, name, version] = cookie.split('=')[1]?.split('.') ?? [];
    expect(cookie.startsWith('__Host-relay_oauth_consent=')).toBe(true);
    expect([params['state'], name, version]).toEqual([state, 'MAIL', '1']);
    expect(params['code_challenge']).toBe(
      createHash('sha256')
        .update(verifier ?? '', 'ascii')
        .digest('base64url'),
    );
    // The verifier never leaves in the URL.
    expect(url.href).not.toContain(verifier);
  });

  it('REQ-466: an api key or the demo token cannot start a consent; only a signed-in session', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/connections/MAIL/consent',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('REQ-466: the callback exchanges the code with the verifier, stores the grant sealed, and logs no token', async () => {
    exchanged.length = 0;
    const { url, cookie } = await start('MAIL');
    const state = url.searchParams.get('state') ?? '';
    const res = await callback(cookie, `code=c0de_never-print&state=${state}`);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      `${PUBLIC}/console/#/integrations?connection=MAIL&consent=granted`,
    );
    expect(String(res.headers['set-cookie'])).toContain(
      '__Host-relay_oauth_consent=; Path=/; Max-Age=0',
    );
    const verifier = cookie.split('=')[1]?.split('.')[1];
    expect(exchanged).toEqual([
      [
        expect.objectContaining({ client_id: 'relay', token_url: CONFIG.token_url }),
        'cs_never-print-this',
        { code: 'c0de_never-print', redirectUri: `${PUBLIC}${CALLBACK}`, codeVerifier: verifier },
      ],
    ]);
    expect((await connection('MAIL')).consent).toMatchObject({ status: 'granted' });
    const row = await grantRow('MAIL');
    expect(row?.status).toBe('granted');
    expect(row?.t).not.toContain('never-print');
    const audit = await h.tdb.pool.query<{ summary: object; actor_id: string | null }>(
      `SELECT summary, actor_id FROM audit_events WHERE action = 'connection_consented'`,
    );
    expect(audit.rows).toEqual([
      { summary: { version: 1, refresh_token: true }, actor_id: userId },
    ]);
    const logged = logLines.join('');
    for (const secret of [
      'at_never',
      'rt_never',
      'c0de_never',
      'cs_never',
      verifier ?? 'x',
      state,
    ]) {
      expect(logged).not.toContain(secret);
    }
  });

  it('REQ-466: a callback whose state differs from the cookie, or with no cookie, stores nothing and calls no provider', async () => {
    exchanged.length = 0;
    await put('FORGED');
    const { cookie } = await start('FORGED');
    const wrong = await callback(cookie, 'code=attacker&state=not-the-cookie-state');
    expect(wrong.headers.location).toBe(
      `${PUBLIC}/console/#/integrations?connection=FORGED&consent=consent_state_mismatch`,
    );
    const none = await callback('', 'code=attacker&state=x');
    expect(none.headers.location).toBe(
      `${PUBLIC}/console/#/integrations?consent=consent_state_mismatch`,
    );
    expect(exchanged).toEqual([]);
    expect(await grantRow('FORGED')).toBeUndefined();
  });

  it('REQ-466: a provider error, a new version meanwhile, or a refused exchange each redirect with their reason', async () => {
    await put('CHANGES');
    let flow = await start('CHANGES');
    const denied = await callback(
      flow.cookie,
      `error=access_denied&state=${flow.url.searchParams.get('state') ?? ''}`,
    );
    expect(denied.headers.location).toContain('consent=consent_denied');

    flow = await start('CHANGES');
    await put('CHANGES');
    const moved = await callback(
      flow.cookie,
      `code=c&state=${flow.url.searchParams.get('state') ?? ''}`,
    );
    expect(moved.headers.location).toContain('consent=consent_version_changed');

    flow = await start('CHANGES');
    answer = { kind: 'failed', error: 'HTTP 400' };
    try {
      const refused = await callback(
        flow.cookie,
        `code=c&state=${flow.url.searchParams.get('state') ?? ''}`,
      );
      expect(refused.headers.location).toContain('consent=consent_exchange_failed');
    } finally {
      answer = {
        kind: 'tokens',
        accessToken: 'at_never-print-this',
        expiresInSeconds: 3_600,
        refreshToken: null,
      };
    }
    expect(await grantRow('CHANGES')).toBeUndefined();
  });

  it('REQ-466: disconnect drops the tokens and shows the consent revoked; a second disconnect records nothing', async () => {
    const first = await h.app.inject({
      method: 'POST',
      url: '/connections/MAIL/disconnect',
      headers: session,
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(Connection.parse(JSON.parse(first.body)).consent).toMatchObject({
      status: 'revoked',
      reason: 'disconnected',
    });
    expect(await grantRow('MAIL')).toEqual({ status: 'revoked', t: '' });
    await h.app.inject({ method: 'POST', url: '/connections/MAIL/disconnect', headers: session });
    const audit = await h.tdb.pool.query(
      `SELECT 1 FROM audit_events WHERE action = 'connection_disconnected'`,
    );
    expect(audit.rowCount).toBe(1);
  });

  it('REQ-466: start sends the audience when set, and refuses a missing or disabled connection before setting a cookie', async () => {
    await put('AUD', 'oauth2_authorization_code', {
      ...CONFIG,
      audience: 'https://graph.example.test',
    });
    const { url } = await start('AUD');
    expect(url.searchParams.get('audience')).toBe('https://graph.example.test');

    const missing = await h.app.inject({
      method: 'POST',
      url: '/connections/NOPE/consent',
      headers: session,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['set-cookie']).toBeUndefined();

    await h.app.inject({ method: 'POST', url: '/connections/AUD/disable', headers: AUTH });
    const disabled = await h.app.inject({
      method: 'POST',
      url: '/connections/AUD/consent',
      headers: session,
    });
    expect(disabled.statusCode).toBe(422);
    expect(disabled.headers['set-cookie']).toBeUndefined();
  });

  it('REQ-466: a callback without a signed-in session, even with an api key and a valid flow, calls no provider', async () => {
    exchanged.length = 0;
    await put('NOSESSION');
    const { url, cookie } = await start('NOSESSION');
    const res = await h.app.inject({
      method: 'GET',
      url: `${CALLBACK}?code=c&state=${url.searchParams.get('state') ?? ''}`,
      headers: { ...AUTH, cookie },
    });
    expect(res.statusCode).toBe(403);
    expect(exchanged).toEqual([]);
    expect(await grantRow('NOSESSION')).toBeUndefined();
  });

  it('REQ-466: changing a consented connection to another type drops its tokens in the same write', async () => {
    await put('SWITCH');
    const { url, cookie } = await start('SWITCH');
    await callback(cookie, `code=c&state=${url.searchParams.get('state') ?? ''}`);
    expect((await grantRow('SWITCH'))?.status).toBe('granted');
    expect((await put('SWITCH', 'bearer', {})).statusCode).toBe(201);
    expect(await grantRow('SWITCH')).toEqual({ status: 'revoked', t: '' });
    const audit = await h.tdb.pool.query<{ summary: { consent_revoked?: boolean } }>(
      `SELECT summary FROM audit_events WHERE action = 'connection_version_added' AND target_id = 'SWITCH'
       ORDER BY id`,
    );
    expect(audit.rows.map((r) => r.summary.consent_revoked ?? false)).toEqual([false, true]);
  });

  it('REQ-466: a change to the connection committing while the consent is written wins, so no grant outlives it', async () => {
    await put('RACE');
    const flow = await start('RACE');
    // The change takes the connection's row lock before the consent's write and commits after
    // it has started waiting, as a PUT racing the callback would.
    const held = await h.tdb.pool.connect();
    let committed: Promise<unknown> = Promise.resolve();
    const before = answer;
    answer = {
      kind: 'tokens',
      accessToken: 'at_race',
      expiresInSeconds: 3_600,
      refreshToken: 'rt_race',
    };
    const exchangeOnce = exchanged.length;
    try {
      await held.query('BEGIN');
      await held.query(`UPDATE connections SET status = 'disabled' WHERE name = 'RACE'`);
      committed = new Promise((r) => setTimeout(r, 300)).then(() => held.query('COMMIT'));
      const res = await callback(
        flow.cookie,
        `code=c&state=${flow.url.searchParams.get('state') ?? ''}`,
      );
      expect(exchanged.length).toBe(exchangeOnce + 1);
      expect(res.headers.location).toContain('consent=consent_version_changed');
    } finally {
      await committed;
      held.release();
      answer = before;
    }
    expect(await grantRow('RACE')).toBeUndefined();
  });

  it('REQ-466: a connection of another type takes no consent, and its read has no consent field', async () => {
    await put('PLAIN', 'bearer', {});
    const res = await h.app.inject({
      method: 'POST',
      url: '/connections/PLAIN/consent',
      headers: session,
    });
    expect(res.statusCode).toBe(422);
    expect((await connection('PLAIN')).consent).toBeUndefined();
  });

  it('REQ-466: a check on a consent connection is refused rather than sent', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/connections/MAIL/check',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: JSON.stringify({ url: 'https://graph.example.test/me' }),
    });
    expect(res.statusCode).toBe(422);
  });
});
