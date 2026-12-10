import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErrorBody } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { createMockEmbedder, type Embedder } from '@relay/engine';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-752 part four (D-2322): knowledge-base uploads and workflow sample, pin and capture saves
// are held to the plan's storage_bytes in multi mode, on a relay_api login so the org's total
// goes through the owner's function. Single mode's install is never held.
const FULL = 'ws_store_full';
const OPEN = 'ws_store_open';
const BARE = 'ws_store_bare';
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_KNOWLEDGE_BASE: 'true',
  RELAY_SAMPLE_CAPTURE: 'true',
};
const JSON_TYPE = { 'content-type': 'application/json' };
const WARNING = /^storage_bytes; used=(\d+); limit=(\d+)$/;

let embedCalls = 0;
const mock = createMockEmbedder();
const embedder: Embedder = {
  model: mock.model,
  async embed(texts, signal) {
    embedCalls += 1;
    return mock.embed(texts, signal);
  },
};

let owner: ApiHarness;
let h: ApiHarness;
let seq = 0;

async function key(on: ApiHarness, workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(on.db, { workspaceId }).create({
    id: `key_store${String(++seq).padStart(5, '0')}`,
    name: 'storage',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write', 'runs:read'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

const setLimit = (org: string, bytes: number | null) =>
  owner.tdb.pool.query(`UPDATE org_plans SET limits = $2 WHERE org_id = $1`, [
    org,
    JSON.stringify(bytes === null ? {} : { storage_bytes: bytes }),
  ]);

/** The org's stored bytes as the gate and the usage page measure them. */
async function stored(workspaceId: string): Promise<number> {
  const client = await owner.tdb.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('relay.workspace_id', $1, true)", [workspaceId]);
    const res = await client.query<{ n: string }>('SELECT relay_plan_storage() AS n');
    return Number(res.rows[0]?.n);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function counts(workspaceId: string) {
  const res = await owner.tdb.pool.query<{ docs: string; chunks: string; samples: string }>(
    `SELECT (SELECT count(*) FROM kb_documents WHERE workspace_id = $1) AS docs,
            (SELECT count(*) FROM kb_chunks WHERE workspace_id = $1) AS chunks,
            (SELECT count(*) FROM workflow_samples WHERE workspace_id = $1) AS samples`,
    [workspaceId],
  );
  return res.rows[0];
}

async function base(on: ApiHarness, headers: Record<string, string>, name: string) {
  const made = await on.app.inject({
    method: 'POST',
    url: '/knowledge-bases',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ name }),
  });
  expect(made.statusCode, made.body).toBe(201);
}

const upload = (on: ApiHarness, headers: Record<string, string>, name: string, text: string) =>
  on.app.inject({
    method: 'POST',
    url: `/knowledge-bases/${name}/documents`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ title: 'Handbook', text }),
  });

async function workflow(on: ApiHarness, headers: Record<string, string>, id: string) {
  const made = await on.app.inject({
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
  expect(made.statusCode, made.body).toBe(201);
  // Multi mode picks the workflow id itself (REQ-705).
  return z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
}

const addSample = (
  on: ApiHarness,
  headers: Record<string, string>,
  wf: string,
  data: Record<string, unknown>,
) =>
  on.app.inject({
    method: 'POST',
    url: `/workflows/${wf}/samples`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ name: `s${String(++seq)}`, data }),
  });

const refusal = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

/** Holds a table the storage measure reads, so a read of it waits past its timeout. */
async function holdingSteps<T>(fn: () => Promise<T>): Promise<T> {
  const blocker = await owner.tdb.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE steps IN ACCESS EXCLUSIVE MODE');
    return await fn();
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
}

describe('storage limits in multi mode (REQ-752 part four)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: ENV, embedder });
    await owner.tdb.pool.query(`INSERT INTO organizations (id, name)
        VALUES ('org_store_full', 'Full'), ('org_store_open', 'Open'), ('org_store_bare', 'Bare');
      INSERT INTO workspaces (id, org_id, name)
        VALUES ('${FULL}', 'org_store_full', 'Full'), ('${OPEN}', 'org_store_open', 'Open'),
          ('${BARE}', 'org_store_bare', 'Bare');
      INSERT INTO org_plans (org_id, plan_key, limits)
        VALUES ('org_store_full', 'free', '{}'), ('org_store_open', 'free', '{"workflows": 50}')`);
    const login = `relay_store_${randomBytes(5).toString('hex')}`;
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
      embedder,
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it('REQ-752: an upload at the storage limit is 409 plan_limit_reached, embeds nothing and stores nothing', async () => {
    const full = await key(owner, FULL);
    await base(h, full, 'kb_full');
    const wf = await workflow(h, full, 'store_seed');
    // Something stored, then a limit of exactly that: the org is at 100%.
    expect((await addSample(h, full, wf, { seed: 'x'.repeat(200) })).statusCode).toBe(201);
    const used = await stored(FULL);
    await setLimit('org_store_full', used);
    const before = await counts(FULL);
    const calls = embedCalls;
    const res = await upload(h, full, 'kb_full', 'Refunds take five days.');
    expect(res.statusCode, res.body).toBe(409);
    const error = refusal(res.body);
    expect(error.code).toBe('plan_limit_reached');
    expect(error.message).toContain(`allows ${String(used)} bytes of storage`);
    expect(error.message).toContain('delete knowledge-base documents or samples');
    expect(error.details).toEqual([
      {
        code: 'plan_limit_reached',
        path: 'plan.limits.storage_bytes',
        message: `${String(used)} of ${String(used)} used`,
      },
    ]);
    expect(embedCalls).toBe(calls);
    expect(await counts(FULL)).toEqual(before);
    const audit = await owner.tdb.pool.query(
      `SELECT 1 FROM audit_events WHERE workspace_id = $1 AND action = 'knowledge_base_document_added'`,
      [FULL],
    );
    expect(audit.rowCount).toBe(0);
  });

  it('REQ-752: under the limit an upload is stored with no warning, and counts toward storage', async () => {
    const full = await key(owner, FULL);
    await base(h, full, 'kb_roomy');
    const used = await stored(FULL);
    await setLimit('org_store_full', used + 10_000_000);
    const res = await upload(h, full, 'kb_roomy', 'Refunds take five days.');
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['relay-plan-warning']).toBeUndefined();
    expect(await stored(FULL)).toBeGreaterThan(used);
  });

  it('REQ-752: from 80% an upload answers Relay-Plan-Warning with what it brings the org to', async () => {
    const full = await key(owner, FULL);
    await base(h, full, 'kb_warn');
    const used = await stored(FULL);
    // One short chunk adds a little over one 1536-dimension embedding (about 6 KB).
    const limit = used + 7_000;
    await setLimit('org_store_full', limit);
    const res = await upload(h, full, 'kb_warn', 'Refunds take five days.');
    expect(res.statusCode, res.body).toBe(201);
    const [, after, max] = WARNING.exec(String(res.headers['relay-plan-warning'])) ?? [];
    expect(Number(max)).toBe(limit);
    expect(Number(after)).toBeGreaterThan(used + 6_000);
    expect(Number(after)).toBeLessThanOrEqual(limit);
    // The estimate is the raw size, at least what was stored (D-2321).
    expect(Number(after)).toBeGreaterThanOrEqual(await stored(FULL));
  });

  it('REQ-752: a sample, a pin or a captured sample past the limit is 409 and nothing is saved; a smaller replacement passes', async () => {
    const full = await key(owner, FULL);
    const wf = await workflow(h, full, 'store_samples');
    await setLimit('org_store_full', null);
    const kept = await addSample(h, full, wf, { big: 'y'.repeat(2_000) });
    expect(kept.statusCode, kept.body).toBe(201);
    const keptId = z.object({ id: z.string() }).parse(JSON.parse(kept.body)).id;
    const opened = await h.app.inject({
      method: 'POST',
      url: `/workflows/${wf}/sample-captures`,
      headers: { ...full, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'Captured' }),
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const { path } = z.object({ path: z.string() }).parse(JSON.parse(opened.body));
    const send = () =>
      h.app.inject({
        method: 'POST',
        url: path,
        remoteAddress: '192.0.2.81',
        headers: JSON_TYPE,
        payload: JSON.stringify({ order: 7 }),
      });

    await setLimit('org_store_full', await stored(FULL));
    const before = await counts(FULL);
    const sample = await addSample(h, full, wf, { order: 1 });
    expect(sample.statusCode, sample.body).toBe(409);
    expect(refusal(sample.body).details?.[0]?.path).toBe('plan.limits.storage_bytes');
    const pin = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${wf}/pins/done`,
      headers: { ...full, ...JSON_TYPE },
      payload: JSON.stringify({ data: { sent: true } }),
    });
    expect(pin.statusCode, pin.body).toBe(409);
    expect(refusal(pin.body).code).toBe('plan_limit_reached');
    const grown = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${wf}/samples/${keptId}`,
      headers: { ...full, ...JSON_TYPE },
      payload: JSON.stringify({
        name: 'bigger',
        data: { big: 'y'.repeat(2_000), more: 'z'.repeat(2_000) },
        contains_personal_data: true,
      }),
    });
    expect(grown.statusCode, grown.body).toBe(409);
    const captured = await send();
    expect(captured.statusCode, captured.body).toBe(409);
    expect(refusal(captured.body).code).toBe('plan_limit_reached');
    // The public sender isn't told the org's numbers.
    expect(refusal(captured.body).message).not.toMatch(/\d/);
    expect(await counts(FULL)).toEqual(before);

    const smaller = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${wf}/samples/${keptId}`,
      headers: { ...full, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'smaller', data: { a: 1 }, contains_personal_data: true }),
    });
    expect(smaller.statusCode, smaller.body).toBe(200);

    // The refused capture rolled its token back, so it works once there is room; the public
    // answer carries no warning header.
    await setLimit('org_store_full', (await stored(FULL)) + 1_000);
    const later = await send();
    expect(later.statusCode, later.body).toBe(202);
    expect(later.headers['relay-plan-warning']).toBeUndefined();
    const fresh = await addSample(h, full, wf, { order: 2 });
    expect(fresh.statusCode, fresh.body).toBe(201);
    expect(String(fresh.headers['relay-plan-warning'])).toMatch(WARNING);
  });

  it('REQ-752: a plan with no storage limit, or an org with no plan row, reads no storage', async () => {
    for (const ws of [OPEN, BARE]) {
      const k = await key(owner, ws);
      await base(h, k, `kb_free_${ws}`);
      const wf = await workflow(h, k, `store_free_${ws}`);
      // The storage measure reads steps; held, any read of it would wait until a 503.
      const [up, sample] = await holdingSteps(async () => [
        await upload(h, k, `kb_free_${ws}`, 'Refunds take five days.'),
        await addSample(h, k, wf, { order: 1 }),
      ]);
      expect([ws, up.statusCode, up.headers['relay-plan-warning']]).toEqual([ws, 201, undefined]);
      expect([ws, sample.statusCode]).toEqual([ws, 201]);
    }
  }, 20_000);

  it('REQ-752: a storage read past its timeout answers 503 database_busy with Retry-After and stores nothing', async () => {
    const full = await key(owner, FULL);
    await base(h, full, 'kb_slow');
    await setLimit('org_store_full', (await stored(FULL)) + 10_000_000);
    const before = await counts(FULL);
    const res = await holdingSteps(() => upload(h, full, 'kb_slow', 'Refunds take five days.'));
    expect(res.statusCode, res.body).toBe(503);
    expect(refusal(res.body).code).toBe('database_busy');
    expect(res.headers['retry-after']).toBe('30');
    expect(await counts(FULL)).toEqual(before);
  }, 20_000);
});

describe('storage limits in single mode (REQ-752 part four)', () => {
  let single: ApiHarness;
  beforeAll(async () => {
    single = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_KNOWLEDGE_BASE: 'true' },
      embedder,
    });
    // A spent storage limit on the install's org is never read in single mode.
    await single.tdb.pool.query(
      `UPDATE org_plans SET limits = '{"storage_bytes": 0}' WHERE org_id = 'org_default'`,
    );
  });
  afterAll(async () => single.close());

  it('REQ-752: single mode uploads and saves samples as before, with no plan header', async () => {
    const k = await key(single, DEFAULT_WORKSPACE_ID);
    await base(single, k, 'kb_single');
    const up = await upload(single, k, 'kb_single', 'Refunds take five days.');
    expect(up.statusCode, up.body).toBe(201);
    expect(up.headers['relay-plan-warning']).toBeUndefined();
    const made = await single.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...k, ...JSON_TYPE },
      payload: JSON.stringify({
        id: 'single_samples',
        name: 'single',
        trigger: { type: 'manual' },
        entry: 'done',
        limits: { max_steps: 5 },
        nodes: [
          { id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } },
        ],
      }),
    });
    expect(made.statusCode, made.body).toBe(201);
    const sample = await addSample(single, k, 'single_samples', { order: 1 });
    expect(sample.statusCode, sample.body).toBe(201);
    expect(sample.headers['relay-plan-warning']).toBeUndefined();
  });
});
