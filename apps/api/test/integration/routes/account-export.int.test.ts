import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountExportCreated, AccountExports, ErrorBody } from '@relay/contract';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const CSRF = { 'x-relay-csrf': '1' };
const PUBLIC_URL = 'https://relay.example.test';
const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;

async function signedInUser(h: ApiHarness): Promise<{ id: string; email: string; cookie: string }> {
  const suffix = randomUUID().slice(0, 8);
  const id = `usr_${randomUUID()}`;
  const email = `${suffix}@example.com`;
  await h.db.insertInto('users').values({ id, email, email_verified_at: new Date() }).execute();
  const minted = mintSessionToken();
  await h.db
    .insertInto('sessions')
    .values({
      id: `ses_${randomUUID()}`,
      token_sha256: minted.tokenSha256,
      user_id: id,
      method: 'oidc',
      expires_at: new Date(Date.now() + 600_000),
      user_agent: 'Firefox',
    })
    .execute();
  return { id, email, cookie: sessionCookie(minted.token, 600).split(';')[0] ?? '' };
}

const call = (h: ApiHarness, method: 'GET' | 'POST', url: string, cookie: string | null) =>
  h.app.inject({ method, url, headers: cookie === null ? CSRF : { ...CSRF, cookie } });

describe('export my data in multi mode (REQ-726 part three, D-2407)', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TENANCY: 'multi',
        RELAY_DEMO_TOKEN: '',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_PUBLIC_URL: PUBLIC_URL,
      },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it('REQ-726: POST /account/export builds the file, emails a notice, lists it and serves it to its owner only', async () => {
    const me = await signedInUser(h);
    const made = await call(h, 'POST', '/account/export', me.cookie);
    expect(made.statusCode, made.body).toBe(201);
    expect(made.headers['cache-control']).toBe('no-store');
    const created = AccountExportCreated.parse(JSON.parse(made.body));
    expect(created.emailed).toBe(true);
    expect(Date.parse(created.expires_at) - Date.parse(created.created_at)).toBe(7 * 86_400_000);

    const mail = await h.db
      .selectFrom('email_outbox')
      .select(['template', 'body_text'])
      .where('to_address', '=', me.email)
      .execute();
    expect(mail).toHaveLength(1);
    expect(mail[0]?.template).toBe('data_export');
    expect(mail[0]?.body_text).toContain(
      `${PUBLIC_URL}/console/#/settings/account?export=${created.id}`,
    );

    const listed = await call(h, 'GET', '/account/exports', me.cookie);
    expect(listed.statusCode).toBe(200);
    expect(AccountExports.parse(JSON.parse(listed.body)).exports.map((e) => e.id)).toEqual([
      created.id,
    ]);

    const file = await call(h, 'GET', `/account/exports/${created.id}`, me.cookie);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toMatch(/^application\/json/);
    expect(file.headers['content-disposition']).toMatch(
      /^attachment; filename="relay-account-export-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    expect(Buffer.byteLength(file.body, 'utf8')).toBe(created.bytes);
    const doc: unknown = JSON.parse(file.body);
    expect(doc).toMatchObject({
      format: 'relay.account_export',
      account: { id: me.id, email: me.email },
      sessions: [{ user_agent: 'Firefox' }],
    });

    const other = await signedInUser(h);
    const theirs = await call(h, 'GET', `/account/exports/${created.id}`, other.cookie);
    expect(theirs.statusCode).toBe(404);
    expect(codeOf(theirs.body)).toBe('not_found');

    const audit = await h.db
      .selectFrom('audit_events')
      .select(['action'])
      .where('target_id', '=', me.id)
      .execute();
    expect(audit.map((a) => a.action).sort()).toEqual([
      'account_data_downloaded',
      'account_data_exported',
    ]);
  });

  it('REQ-726: a second export within the hour is 429 with Retry-After', async () => {
    const me = await signedInUser(h);
    expect((await call(h, 'POST', '/account/export', me.cookie)).statusCode).toBe(201);
    const again = await call(h, 'POST', '/account/export', me.cookie);
    expect(again.statusCode).toBe(429);
    expect(codeOf(again.body)).toBe('rate_limited');
    const wait = Number(again.headers['retry-after']);
    expect(wait).toBeGreaterThan(3500);
    expect(wait).toBeLessThanOrEqual(3600);
  });

  it('REQ-726: without a session every export route is 401, and a malformed id is 400', async () => {
    for (const [method, url] of [
      ['POST', '/account/export'],
      ['GET', '/account/exports'],
      ['GET', `/account/exports/exp_${randomUUID()}`],
    ] as const) {
      const res = await call(h, method, url, null);
      expect(res.statusCode, url).toBe(401);
    }
    const me = await signedInUser(h);
    expect((await call(h, 'GET', '/account/exports/not-an-id', me.cookie)).statusCode).toBe(400);
  });
});

describe('export my data in single mode (REQ-726 part three)', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-726: single mode builds the export without an email, since account email is multi only', async () => {
    const me = await signedInUser(h);
    const made = await call(h, 'POST', '/account/export', me.cookie);
    expect(made.statusCode, made.body).toBe(201);
    expect(AccountExportCreated.parse(JSON.parse(made.body)).emailed).toBe(false);
    const mail = await h.db
      .selectFrom('email_outbox')
      .select(['id'])
      .where('to_address', '=', me.email)
      .execute();
    expect(mail).toEqual([]);
  });
});

describe('export my data on the graded profile (REQ-726 part three)', () => {
  it('REQ-726: the graded api has no export routes', async () => {
    const h = await startApi();
    try {
      for (const [method, url] of [
        ['POST', '/account/export'],
        ['GET', '/account/exports'],
      ] as const) {
        expect((await call(h, method, url, null)).statusCode, url).toBe(404);
      }
    } finally {
      await h.close();
    }
  });
});
