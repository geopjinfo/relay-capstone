import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErrorBody } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-743: per-org admission in multi mode, on a relay_api login so the org count goes through the
// owner's function. Org E's plan lets 2 runs wait across its two workspaces; org F has no limit.
// No worker runs here, so every triggered run stays waiting.
const E1 = 'ws_adm_e1';
const E2 = 'ws_adm_e2';
const F = 'ws_adm_f';
const JSON_TYPE = { 'content-type': 'application/json' };
const MULTI = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
};
let seq = 0;

async function key(owner: ApiHarness, workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(owner.db, { workspaceId }).create({
    id: `key_adm${String(++seq).padStart(5, '0')}`,
    name: 'plan',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write', 'runs:write'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

const create = (h: ApiHarness, headers: Record<string, string>, id: string) =>
  h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({
      id,
      name: id,
      trigger: { type: 'manual' },
      entry: 'done',
      limits: { max_steps: 5 },
      nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
    }),
  });

async function published(h: ApiHarness, headers: Record<string, string>, id: string) {
  const made = await create(h, headers, id);
  expect(made.statusCode, made.body).toBe(201);
  const wf = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
  const pub = await h.app.inject({ method: 'POST', url: `/workflows/${wf}/publish`, headers });
  expect(pub.statusCode, pub.body).toBe(200);
  return { wf, made };
}

const trigger = (h: ApiHarness, headers: Record<string, string>, workflow: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });

describe('org queue admission in multi mode (REQ-743)', () => {
  let owner: ApiHarness;
  let h: ApiHarness;
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: MULTI });
    await owner.tdb.pool.query(`INSERT INTO organizations (id, name)
        VALUES ('org_adm_e', 'E'), ('org_adm_f', 'F');
      INSERT INTO workspaces (id, org_id, name)
        VALUES ('${E1}', 'org_adm_e', 'E1'), ('${E2}', 'org_adm_e', 'E2'), ('${F}', 'org_adm_f', 'F');
      INSERT INTO org_plans (org_id, plan_key, limits)
        VALUES ('org_adm_e', 'free', '{"queued_jobs": 2}'), ('org_adm_f', 'free', '{}')`);
    const login = `relay_adm_${randomBytes(5).toString('hex')}`;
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
      env: { ...MULTI, DATABASE_URL: url.toString() },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it("REQ-743: once the org's queued_jobs runs wait across its workspaces, the next trigger is 429 org_queue_full with Retry-After", async () => {
    const e1 = await key(owner, E1);
    const e2 = await key(owner, E2);
    const one = await published(h, e1, 'adm_flow_one');
    const two = await published(h, e2, 'adm_flow_two');
    expect((await trigger(h, e1, one.wf)).statusCode).toBe(202);
    expect((await trigger(h, e2, two.wf)).statusCode).toBe(202);
    // Either workspace of the org is now refused: the count is the org's.
    for (const [headers, wf] of [
      [e1, one.wf],
      [e2, two.wf],
    ] as const) {
      const refused = await trigger(h, headers, wf);
      expect(refused.statusCode, refused.body).toBe(429);
      expect(refused.headers['retry-after']).toBe('30');
      expect(ErrorBody.parse(JSON.parse(refused.body)).error).toMatchObject({
        code: 'org_queue_full',
        details: [{ path: 'plan.limits.queued_jobs', message: '2 or more of 2 waiting' }],
      });
    }
    const runs = await owner.tdb.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM runs WHERE workspace_id IN ('${E1}', '${E2}')`,
    );
    expect(runs.rows[0]?.n).toBe('2');
    // A run a worker took is no longer waiting, so the org gets room again.
    await owner.tdb.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w1',
         lease_expires_at = now() + interval '1 minute'
       WHERE workspace_id = '${E1}'`,
    );
    expect((await trigger(h, e2, two.wf)).statusCode).toBe(202);
  });

  it('REQ-743: an org with no queued_jobs limit is never refused', async () => {
    const f = await key(owner, F);
    const { wf } = await published(h, f, 'adm_flow_free');
    for (let i = 0; i < 4; i += 1) expect((await trigger(h, f, wf)).statusCode).toBe(202);
  });
});
