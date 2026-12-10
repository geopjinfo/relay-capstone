import { randomBytes, randomUUID } from 'node:crypto';
import { BillingRedirect, BillingState, CreatedApiKey, type WorkspaceRole } from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import type { BillingGateway } from '../../../src/services/billing-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-771 part three: the real wiring on a relay_api login, with Stripe faked at the gateway.
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_BILLING: 'true',
  STRIPE_WEBHOOK_SECRET: 'whsec_billing_test_secret',
  STRIPE_SECRET_KEY: 'k'.repeat(32),
  STRIPE_TEAM_PRICE_ID: 'price_team1',
  RELAY_PUBLIC_URL: 'https://relay.example.com',
};
const customers: string[] = [];
const gateway: BillingGateway = {
  createCustomer: (orgId) => {
    customers.push(orgId);
    return Promise.resolve({ id: 'cus_int1' });
  },
  createCheckoutSession: () => {
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('stripe answered 500'));
    }
    return Promise.resolve({ url: 'https://checkout.stripe.com/c/pay/cs_int' });
  },
  createPortalSession: () =>
    Promise.resolve({ url: 'https://billing.stripe.com/p/session/ps_int' }),
};

let failNext = false;
let owner: ApiHarness;
let h: ApiHarness;
let ownerSession: Record<string, string>;
beforeAll(async () => {
  owner = await startApi({ env: ENV });
  const login = `relay_billing_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
    billingGateway: gateway,
  });
  ownerSession = await member('owner');
});

async function member(role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(owner.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `billing-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}
afterAll(async () => {
  await h.close();
  await owner.close();
});

const post = (path: string, body?: unknown, auth: Record<string, string> = ownerSession) =>
  h.app.inject({
    method: 'POST',
    url: path,
    headers: body === undefined ? auth : { ...auth, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

describe('billing routes (REQ-771 part three)', () => {
  it('REQ-771: an org with no subscription reads none, checks out to Stripe, and has no portal yet', async () => {
    const state = await h.app.inject({ method: 'GET', url: '/billing', headers: ownerSession });
    expect(state.statusCode, state.body).toBe(200);
    expect(BillingState.parse(state.json())).toEqual({
      status: 'none',
      past_due_since: null,
      has_customer: false,
    });
    failNext = true;
    const failed = await post('/billing/checkout', { plan_key: 'team' });
    expect(failed.statusCode, failed.body).toBe(500);
    const checkout = await post('/billing/checkout', { plan_key: 'team' });
    expect(checkout.statusCode, checkout.body).toBe(200);
    expect(BillingRedirect.parse(checkout.json()).url).toBe(
      'https://checkout.stripe.com/c/pay/cs_int',
    );
    // The failed attempt made the customer first; Stripe's key replays it on the retry.
    expect(customers).toEqual(['org_default', 'org_default']);
    expect((await post('/billing/portal')).statusCode).toBe(404);
    expect((await post('/billing/checkout', { plan_key: 'contact' })).statusCode).toBe(400);
    const audit = await owner.tdb.pool.query(
      `SELECT action FROM audit_events WHERE area = 'platform' AND target_id = 'org_default'`,
    );
    expect(audit.rows).toEqual([{ action: 'checkout_started' }]);
  });

  it('REQ-771: a live subscription refuses a second checkout and opens the portal', async () => {
    await owner.tdb.pool.query(
      `INSERT INTO org_billing (org_id, stripe_customer_id, stripe_subscription_id, status)
       VALUES ('org_default', 'cus_int1', 'sub_int1', 'active')
       ON CONFLICT (org_id) DO UPDATE SET status = 'active'`,
    );
    expect((await post('/billing/checkout', { plan_key: 'team' })).statusCode).toBe(400);
    const portal = await post('/billing/portal');
    expect(portal.statusCode, portal.body).toBe(200);
    expect(BillingRedirect.parse(portal.json()).url).toContain('billing.stripe.com');
    const audit = await owner.tdb.pool.query(
      `SELECT action FROM audit_events WHERE area = 'platform' AND action = 'portal_opened'`,
    );
    expect(audit.rowCount).toBe(1);
  });

  it('REQ-771: an admin session, the demo token and an API key are all refused with 403', async () => {
    const admin = await member('admin');
    expect(
      (await h.app.inject({ method: 'GET', url: '/billing', headers: admin })).statusCode,
    ).toBe(403);
    expect((await post('/billing/portal', undefined, admin)).statusCode).toBe(403);
    expect((await h.app.inject({ method: 'GET', url: '/billing', headers: AUTH })).statusCode).toBe(
      403,
    );
    expect((await post('/billing/checkout', { plan_key: 'team' }, AUTH)).statusCode).toBe(403);
    const key = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...ownerSession, 'content-type': 'application/json' },
      payload: JSON.stringify({
        name: 'all scopes',
        scopes: ['settings:manage', 'workflows:read'],
      }),
    });
    expect(key.statusCode, key.body).toBe(201);
    const bearer = { authorization: `Bearer ${CreatedApiKey.parse(key.json()).key}` };
    expect((await post('/billing/portal', undefined, bearer)).statusCode).toBe(403);
  });

  it('REQ-771: the routes are absent without a Stripe key', async () => {
    const webhookOnly = Object.fromEntries(
      Object.entries(ENV).filter(
        ([k]) => k !== 'STRIPE_SECRET_KEY' && k !== 'STRIPE_TEAM_PRICE_ID',
      ),
    );
    const api = await startApi({ database: owner.tdb, purgeLogin: false, env: webhookOnly });
    try {
      expect(
        (await api.app.inject({ method: 'GET', url: '/billing', headers: AUTH })).statusCode,
      ).toBe(404);
    } finally {
      await api.close();
    }
  });
});
