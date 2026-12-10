import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApiKeyRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-773 with REQ-711: the dunning read takes the request's org, so one org's overdue invoice
// never holds another org's runs. Runs on a relay_api login so the org policy applies.
const B = 'ws_hold_b';
const JSON_TYPE = { 'content-type': 'application/json' };
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_BILLING: 'true',
  STRIPE_WEBHOOK_SECRET: 'whsec_hold_tenants_secret',
};
let owner: ApiHarness;
let h: ApiHarness;
let seq = 0;

async function key(workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(owner.db, { workspaceId }).create({
    id: `key_hold${String(++seq).padStart(5, '0')}`,
    name: 'hold',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write', 'runs:write'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

async function published(headers: Record<string, string>): Promise<string> {
  const made = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({
      id: 'held_flow',
      name: 'held_flow',
      trigger: { type: 'manual' },
      entry: 'done',
      limits: { max_steps: 5 },
      nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
    }),
  });
  expect(made.statusCode, made.body).toBe(201);
  const id = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
  const pub = await h.app.inject({ method: 'POST', url: `/workflows/${id}/publish`, headers });
  expect(pub.statusCode, pub.body).toBe(200);
  return id;
}

const trigger = (headers: Record<string, string>, workflow: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });

describe('billing holds per org in multi mode (REQ-773)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: ENV });
    await owner.db.insertInto('organizations').values({ id: 'org_hold_b', name: 'B' }).execute();
    await owner.db
      .insertInto('workspaces')
      .values({ id: B, org_id: 'org_hold_b', name: 'B' })
      .execute();
    const login = `relay_hold_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await owner.tdb.pool.query(
      `CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`,
    );
    const url = new URL(owner.tdb.url);
    url.username = login;
    url.password = password;
    h = await startApi({
      database: owner.tdb,
      purgeLogin: false,
      env: { ...ENV, DATABASE_URL: url.toString() },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it("REQ-773: a week-overdue org is refused while another org's trigger still starts", async () => {
    const a = await key(DEFAULT_WORKSPACE_ID);
    const b = await key(B);
    const inA = await published(a);
    const inB = await published(b);
    await owner.tdb.pool.query(
      `INSERT INTO org_billing (org_id, status, past_due_since)
       VALUES ('org_hold_b', 'past_due', now() - make_interval(days => 8))`,
    );

    const refused = await trigger(b, inB);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.body).toContain('overdue');
    const started = await trigger(a, inA);
    expect(started.statusCode, started.body).toBe(202);
  });
});
