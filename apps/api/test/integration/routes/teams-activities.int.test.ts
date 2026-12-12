import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ErrorBody, TeamsConversationList, teamsBotUrl, WebhookWithSecret } from '@relay/contract';
import {
  createApiKeyRepository,
  createSessionRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { BOT_FRAMEWORK_METADATA_URL } from '../../../src/lib/bot-framework-token.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-462 part one, D-1355: the Teams bot's messaging endpoint takes only Bot Framework tokens
// for this bot, from this tenant, and records where the bot is installed.
const APP = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const TENANT = '11111111-2222-3333-4444-555555555555';
const SERVICE = 'https://smba.trafficmanager.net/emea/';
const KEYS_URL = 'https://login.botframework.com/v1/.well-known/keys';
const URL_PATH = '/integrations/teams/messages';
const BOT = `28:${APP}`;
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
let signing: CryptoKey;
let published: JWK & { endorsements: string[] };
let keysDown = false;

function token(over: { aud?: string; serviceUrl?: string; exp?: number } = {}): Promise<string> {
  return new SignJWT({ serviceUrl: over.serviceUrl ?? SERVICE })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://api.botframework.com')
    .setAudience(over.aud ?? APP)
    .setIssuedAt()
    .setExpirationTime(over.exp ?? Math.floor(Date.now() / 1_000) + 3_600)
    .sign(signing);
}

function install(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'conversationUpdate',
    id: 'act-1',
    channelId: 'msteams',
    serviceUrl: SERVICE,
    from: { id: '29:ana', name: 'Ana Lima' },
    recipient: { id: BOT, name: 'Relay' },
    conversation: { id: '19:general@thread.tacv2', conversationType: 'channel', tenantId: TENANT },
    channelData: {
      tenant: { id: TENANT },
      team: { id: '19:team@thread.tacv2', name: 'Finance' },
      channel: { id: '19:general@thread.tacv2', name: 'General' },
    },
    membersAdded: [{ id: BOT }],
    ...over,
  };
}

async function post(body: unknown, auth: string | null) {
  return h.app.inject({
    method: 'POST',
    url: URL_PATH,
    headers: {
      'content-type': 'application/json',
      ...(auth === null ? {} : { authorization: auth }),
    },
    payload: JSON.stringify(body),
  });
}

/** A signed-in person with this workspace role, as the cookie and CSRF headers a console sends. */
async function signedIn(role: 'admin' | 'viewer'): Promise<Record<string, string>> {
  const id = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id, email: `${id}@example.com` })
    .execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: id, org_id: DEFAULT_ORG_ID, role: 'member' })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: id, role })
    .execute();
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  return { cookie: sessionCookie(minted.token, 60).split(';')[0] ?? '', 'x-relay-csrf': '1' };
}

const conversations = () =>
  h.db
    .selectFrom('teams_conversations')
    .select(['conversation_id', 'name', 'service_url', 'removed_at'])
    .orderBy('conversation_id')
    .execute();

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signing = pair.privateKey;
  published = { ...(await exportJWK(pair.publicKey)), kid: 'k1', endorsements: ['msteams'] };
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_TEAMS_APPROVALS: 'true',
      RELAY_TEAMS_APP_ID: APP,
      RELAY_TEAMS_APP_PASSWORD: 'teams-app-client-secret-for-tests',
      RELAY_TEAMS_TENANT_ID: TENANT,
      RELAY_PUBLIC_URL: 'https://relay.example.com',
    },
    teamsFetchJson: (url) => {
      if (keysDown) return Promise.reject(new Error('down'));
      if (url === BOT_FRAMEWORK_METADATA_URL) return Promise.resolve({ jwks_uri: KEYS_URL });
      if (url === KEYS_URL) return Promise.resolve({ keys: [published] });
      return Promise.reject(new Error(`unexpected ${url}`));
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.db.deleteFrom('teams_conversations').execute();
});

describe('/integrations/teams/messages (production, RELAY_TEAMS_APPROVALS on)', () => {
  // First, while the api holds no keys yet: tests in a file run in order.
  it("REQ-462: with Microsoft's keys out of reach a token can't be checked: 503, so Teams retries", async () => {
    keysDown = true;
    try {
      const res = await post(install(), `Bearer ${await token()}`);
      expect(res.statusCode).toBe(503);
      expect(errorOf(res.body).code).toBe('teams_unavailable');
      expect(await conversations()).toEqual([]);
    } finally {
      keysDown = false;
    }
  });

  it('REQ-462: a signed install is recorded and audited once; a removal marks it removed', async () => {
    const res = await post(install(), `Bearer ${await token()}`);
    expect(res.statusCode, res.body).toBe(200);
    // Teams sends an install twice (installationUpdate and conversationUpdate): one audit row.
    expect((await post(install(), `Bearer ${await token()}`)).statusCode).toBe(200);
    expect(await conversations()).toEqual([
      {
        conversation_id: '19:general@thread.tacv2',
        name: 'Finance / General',
        service_url: SERVICE,
        removed_at: null,
      },
    ]);
    const removed = await post(
      install({ membersAdded: undefined, membersRemoved: [{ id: BOT }] }),
      `Bearer ${await token()}`,
    );
    expect(removed.statusCode).toBe(200);
    expect((await conversations())[0]?.removed_at).not.toBeNull();
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['action', 'actor_type', 'target_type', 'target_id'])
      .where('target_type', '=', 'teams_conversation')
      .orderBy('id')
      .execute();
    expect(audit.map((a) => a.action)).toEqual(['teams_bot_installed', 'teams_bot_removed']);
    expect(audit[0]).toMatchObject({
      actor_type: 'system',
      target_id: '19:general@thread.tacv2',
    });
  });

  it('REQ-462: no bearer is 401 before the body is read; a bad token is 403 and records nothing', async () => {
    const none = await post(install(), null);
    expect(none.statusCode).toBe(401);
    expect(errorOf(none.body).code).toBe('webhook_signature_missing');
    // Refused before the body is parsed: even a body that isn't JSON gets the 401.
    const junk = await h.app.inject({
      method: 'POST',
      url: URL_PATH,
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(junk.statusCode).toBe(401);
    for (const auth of [
      'Basic abc',
      `Bearer ${await token({ aud: '99999999-2222-3333-4444-555555555555' })}`,
      `Bearer ${await token({ exp: Math.floor(Date.now() / 1_000) - 3_600 })}`,
    ]) {
      const res = await post(install(), auth);
      expect([401, 403], auth).toContain(res.statusCode);
    }
    const forged = await post(install(), `Bearer ${await token({ aud: 'someone-else' })}`);
    expect(forged.statusCode).toBe(403);
    expect(errorOf(forged.body).code).toBe('webhook_signature_invalid');
    expect(await conversations()).toEqual([]);
  });

  it('REQ-462: a forged token with a huge or unparsable body is refused before the body is parsed', async () => {
    const forged = `Bearer ${await token({ aud: 'someone-else' })}`;
    // Parsed first, this would be 413 (over the body limit) or 400 (not JSON), not 403.
    const huge = await post(install({ padding: 'x'.repeat(2 * 1024 * 1024) }), forged);
    expect(huge.statusCode).toBe(403);
    expect(errorOf(huge.body).code).toBe('webhook_signature_invalid');
    const junk = await h.app.inject({
      method: 'POST',
      url: URL_PATH,
      headers: { 'content-type': 'application/json', authorization: forged },
      payload: '{not json',
    });
    expect(junk.statusCode).toBe(403);
    expect(errorOf(junk.body).code).toBe('webhook_signature_invalid');
    // A good token with the same huge body still meets the body limit.
    expect(
      (await post(install({ padding: 'x'.repeat(2 * 1024 * 1024) }), `Bearer ${await token()}`))
        .statusCode,
    ).toBe(413);
    expect(await conversations()).toEqual([]);
  });

  it('REQ-462: a service URL path the table would not hold is refused, not a 500', async () => {
    // The table's CHECK takes a path of up to 256 characters, its leading slash included.
    const longest = `https://smba.trafficmanager.net/${'a'.repeat(254)}/`;
    const over = `https://smba.trafficmanager.net/${'a'.repeat(255)}/`;
    const kept = await post(
      install({ serviceUrl: longest }),
      `Bearer ${await token({ serviceUrl: longest })}`,
    );
    expect(kept.statusCode, kept.body).toBe(200);
    expect((await conversations()).map((c) => c.service_url)).toEqual([longest]);
    await h.db.deleteFrom('teams_conversations').execute();
    const refused = await post(
      install({ serviceUrl: over }),
      `Bearer ${await token({ serviceUrl: over })}`,
    );
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused.body).code).toBe('forbidden');
    expect(await conversations()).toEqual([]);
  });

  it('REQ-462: a live install seen again at another service URL is audited with both URLs', async () => {
    const amer = 'https://smba.trafficmanager.net/amer/';
    const changes = () =>
      h.db
        .selectFrom('audit_events')
        .select(['action', 'target_id', 'summary'])
        .where('target_type', '=', 'teams_conversation')
        .where('action', '=', 'teams_bot_service_url_changed')
        .orderBy('id')
        .execute();
    const before = (await changes()).length;
    expect((await post(install(), `Bearer ${await token()}`)).statusCode).toBe(200);
    // The same URL again is the usual second install activity: no change to record.
    expect((await post(install(), `Bearer ${await token()}`)).statusCode).toBe(200);
    expect(await changes()).toHaveLength(before);
    const moved = await post(
      install({ serviceUrl: amer }),
      `Bearer ${await token({ serviceUrl: amer })}`,
    );
    expect(moved.statusCode, moved.body).toBe(200);
    expect((await conversations()).map((c) => c.service_url)).toEqual([amer]);
    const rows = (await changes()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target_id: '19:general@thread.tacv2',
      summary: { tenant_id: TENANT, service_url: { before: SERVICE, after: amer } },
    });
  });

  it("REQ-462: an activity must repeat its token's serviceUrl and come from the bot's tenant", async () => {
    const moved = await post(
      install({ serviceUrl: 'https://smba.trafficmanager.net/amer/' }),
      `Bearer ${await token()}`,
    );
    expect(moved.statusCode).toBe(403);
    expect(errorOf(moved.body).code).toBe('webhook_signature_invalid');
    const off = 'https://evil.example.com/emea/';
    const offHost = await post(
      install({ serviceUrl: off }),
      `Bearer ${await token({ serviceUrl: off })}`,
    );
    expect(offHost.statusCode).toBe(403);
    expect(errorOf(offHost.body).code).toBe('forbidden');
    const other = '99999999-2222-3333-4444-555555555555';
    const tenant = await post(
      install({
        channelData: { tenant: { id: other } },
        conversation: { id: 'x', conversationType: 'channel', tenantId: other },
      }),
      `Bearer ${await token()}`,
    );
    expect(tenant.statusCode).toBe(403);
    expect(errorOf(tenant.body).code).toBe('forbidden');
    expect(await conversations()).toEqual([]);
  });

  it('REQ-462: a message or another activity is answered 200 and changes nothing', async () => {
    const res = await post(
      install({ type: 'message', membersAdded: undefined, text: 'hi' }),
      `Bearer ${await token()}`,
    );
    expect(res.statusCode).toBe(200);
    expect(await conversations()).toEqual([]);
  });

  it('REQ-462: a body that is not an activity is 400 once the token checks out', async () => {
    const res = await post({ hello: 'world' }, `Bearer ${await token()}`);
    expect(res.statusCode).toBe(400);
  });

  it('REQ-462: a teams_bot endpoint is taken only for a conversation the bot is installed in', async () => {
    const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
    const CHANNEL = '19:general@thread.tacv2';
    const create = (url: string) =>
      h.app.inject({
        method: 'POST',
        url: '/webhooks',
        headers: JSON_AUTH,
        payload: JSON.stringify({ kind: 'teams_bot', url, event_types: ['run.waiting_approval'] }),
      });
    // Not installed yet, then not a Connector URL at all, then the wrong region for it.
    expect((await create(teamsBotUrl(SERVICE, CHANNEL))).statusCode).toBe(400);
    expect((await post(install(), `Bearer ${await token()}`)).statusCode).toBe(200);
    for (const url of [
      'https://evil.example.com/emea/v3/conversations/x/activities',
      teamsBotUrl('https://smba.trafficmanager.net/amer/', CHANNEL),
      teamsBotUrl(SERVICE, '19:other@thread.tacv2'),
    ]) {
      expect((await create(url)).statusCode, url).toBe(400);
    }
    const res = await create(teamsBotUrl(SERVICE, CHANNEL));
    expect(res.statusCode, res.body).toBe(201);
    const made = WebhookWithSecret.parse(JSON.parse(res.body));
    // The listing names the chat by origin only, like the chat webhooks.
    expect(made).toMatchObject({ kind: 'teams_bot', url: 'https://smba.trafficmanager.net/…' });
    // A change of URL must still name an installed conversation.
    const patched = await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/${made.id}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ url: teamsBotUrl(SERVICE, '19:other@thread.tacv2') }),
    });
    expect(patched.statusCode).toBe(400);
    expect(errorOf(patched.body).message).toMatch(/not installed/);
    // Once the bot is removed, no new endpoint can point there.
    await post(
      install({ membersAdded: undefined, membersRemoved: [{ id: BOT }] }),
      `Bearer ${await token()}`,
    );
    expect((await create(teamsBotUrl(SERVICE, CHANNEL))).statusCode).toBe(400);
    await h.app.inject({ method: 'DELETE', url: `/webhooks/${made.id}`, headers: AUTH });
  });

  it('REQ-462: an admin lists where the bot is installed, each with its teams_bot URL; removed ones are left out', async () => {
    const auth = `Bearer ${await token()}`;
    expect((await post(install(), auth)).statusCode).toBe(200);
    const chat = install({
      conversation: {
        id: '19:chat@thread.v2',
        conversationType: 'groupChat',
        name: 'Payroll',
        tenantId: TENANT,
      },
    });
    expect((await post(chat, auth)).statusCode).toBe(200);
    expect(
      (await post({ ...chat, membersAdded: undefined, membersRemoved: [{ id: BOT }] }, auth))
        .statusCode,
    ).toBe(200);
    const res = await h.app.inject({ method: 'GET', url: '/teams/conversations', headers: AUTH });
    expect(res.statusCode, res.body).toBe(200);
    const listed = TeamsConversationList.parse(JSON.parse(res.body)).conversations;
    expect(listed.map((c) => ({ ...c, installed_at: typeof c.installed_at }))).toEqual([
      {
        conversation_id: '19:general@thread.tacv2',
        conversation_type: 'channel',
        name: 'Finance / General',
        bot_url: teamsBotUrl(SERVICE, '19:general@thread.tacv2'),
        installed_at: 'string',
      },
    ]);
    // The URL listed is one the api takes for a teams_bot endpoint.
    const made = await h.app.inject({
      method: 'POST',
      url: '/webhooks',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: JSON.stringify({
        url: listed[0]?.bot_url,
        kind: 'teams_bot',
        event_types: ['run.waiting_approval'],
      }),
    });
    expect(made.statusCode, made.body).toBe(201);
    const { id } = WebhookWithSecret.parse(JSON.parse(made.body));
    await h.app.inject({ method: 'DELETE', url: `/webhooks/${id}`, headers: AUTH });
  });

  it('REQ-462: GET /teams/conversations refuses a viewer session and an API key, whatever its scopes', async () => {
    const list = (headers: Record<string, string>) =>
      h.app.inject({ method: 'GET', url: '/teams/conversations', headers });
    // An admin session is let in, so the refusals below are the role and the key, not the session.
    expect((await list(await signedIn('admin'))).statusCode).toBe(200);
    const viewer = await list(await signedIn('viewer'));
    expect(viewer.statusCode, viewer.body).toBe(403);
    expect(errorOf(viewer.body).code).toBe('forbidden');
    const k = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_teams_conversations',
      name: 'teams conversations',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      // webhooks:manage is never a key scope, so the key holds other broad ones instead.
      scopes: ['runs:read', 'workflows:write', 'settings:manage'],
      createdByUserId: null,
      expiresAt: null,
    });
    const keyed = await list({ authorization: `Bearer ${k.key}` });
    expect(keyed.statusCode, keyed.body).toBe(403);
    expect(errorOf(keyed.body).code).toBe('forbidden');
  });
});
