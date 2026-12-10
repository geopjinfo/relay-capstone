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
/** Runs while an upload embeds, between its first storage check and the write's. */
let duringEmbed: (() => Promise<unknown>) | null = null;
const mock = createMockEmbedder();
const embedder: Embedder = {
  model: mock.model,
  async embed(texts, signal) {
    embedCalls += 1;
    await duringEmbed?.();
    return mock.embed(texts, signal);
  },
};

let owner: ApiHarness;
let h: ApiHarness;
let seq = 0;

async function key(
  on: ApiHarness,
  workspaceId: string,
  scopes: readonly string[] = ['workflows:read', 'workflows:write', 'runs:read'],
) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(on.db, { workspaceId }).create({
    id: `key_store${String(++seq).padStart(5, '0')}`,
    name: 'storage',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: [...scopes],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

let orgs = 0;
/**
 * A new org and workspace with a plan row and no limit. The api keeps each org's storage total
 * for 60 s (D-2322), so a test that needs the gate to read the org afresh starts with its own.
 */
async function freshOrg(): Promise<{ readonly org: string; readonly ws: string }> {
  const n = String(++orgs);
  const org = `org_store_new${n}`;
  const ws = `ws_store_new${n}`;
  await owner.tdb.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [org]);
  await owner.tdb.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [
    ws,
    org,
  ]);
  await owner.tdb.pool.query(
    `INSERT INTO org_plans (org_id, plan_key, limits) VALUES ($1, 'free', '{}')`,
    [org],
  );
  return { org, ws };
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

const putPin = (headers: Record<string, string>, wf: string, data: Record<string, unknown>) =>
  h.app.inject({
    method: 'PUT',
    url: `/workflows/${wf}/pins/done`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ data }),
  });

/** Opens a capture session and returns its public path. */
async function openCapture(headers: Record<string, string>, wf: string): Promise<string> {
  const opened = await h.app.inject({
    method: 'POST',
    url: `/workflows/${wf}/sample-captures`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ name: 'Captured' }),
  });
  expect(opened.statusCode, opened.body).toBe(201);
  return z.object({ path: z.string() }).parse(JSON.parse(opened.body)).path;
}

const capture = (path: string, body: Record<string, unknown>) =>
  h.app.inject({
    method: 'POST',
    url: path,
    remoteAddress: '192.0.2.82',
    headers: JSON_TYPE,
    payload: JSON.stringify(body),
  });

/** `n` characters that don't compress, so a sample stores about what its estimate counts. */
const noise = (n: number) => randomBytes(n).toString('base64').slice(0, n);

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
    const { org, ws } = await freshOrg();
    const full = await key(owner, ws);
    const wf = await workflow(h, full, 'store_samples');
    const big = noise(2_000);
    const kept = await addSample(h, full, wf, { big });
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

    const spent = await stored(ws);
    await setLimit(org, spent);
    const before = await counts(ws);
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
        data: { big, more: noise(2_000) },
        contains_personal_data: true,
      }),
    });
    expect(grown.statusCode, grown.body).toBe(409);
    const captured = await send();
    expect(captured.statusCode, captured.body).toBe(409);
    expect(refusal(captured.body).code).toBe('plan_limit_reached');
    // The public sender isn't told the org's numbers.
    expect(refusal(captured.body).message).not.toMatch(/\d/);
    expect(await counts(ws)).toEqual(before);

    const smaller = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${wf}/samples/${keptId}`,
      headers: { ...full, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'smaller', data: { a: 1 }, contains_personal_data: true }),
    });
    expect(smaller.statusCode, smaller.body).toBe(200);

    // The refused capture rolled its token back, so it works once there is room; the public
    // answer carries no warning header. The shrinking save dropped this process's cached total,
    // so the gate counts room from what is stored now (D-2322).
    await setLimit(org, (await stored(ws)) + 200);
    const later = await send();
    expect(later.statusCode, later.body).toBe(202);
    expect(later.headers['relay-plan-warning']).toBeUndefined();
    // Room for one more sample that lands past 80%, so it carries the warning.
    await setLimit(org, (await stored(ws)) + 300);
    const fresh = await addSample(h, full, wf, { order: 2, pad: noise(250) });
    expect(fresh.statusCode, fresh.body).toBe(201);
    expect(String(fresh.headers['relay-plan-warning'])).toMatch(WARNING);
  });

  it('REQ-752: at the limit, deleting a document makes room at once and the retried upload is admitted', async () => {
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws);
    await base(h, k, 'kb_del');
    const first = await upload(h, k, 'kb_del', 'Refunds take five days.');
    expect(first.statusCode, first.body).toBe(201);
    const docId = z.object({ id: z.string() }).parse(JSON.parse(first.body)).id;
    // Room for less than one more document: the upload's estimate runs a little over what it stores.
    await setLimit(org, (await stored(ws)) + 100);
    // The refusal caches the org's total, so the retry below would see it for 60 s.
    expect((await upload(h, k, 'kb_del', 'Refunds take nine days.')).statusCode).toBe(409);
    const gone = await h.app.inject({
      method: 'DELETE',
      url: `/knowledge-bases/kb_del/documents/${docId}`,
      headers: k,
    });
    expect(gone.statusCode, gone.body).toBe(200);
    const retry = await upload(h, k, 'kb_del', 'Refunds take nine days.');
    expect(retry.statusCode, retry.body).toBe(201);
  });

  it('REQ-752: at the limit, deleting a sample or a pin makes room at once', async () => {
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws);
    const wf = await workflow(h, k, 'store_del');
    const made = await addSample(h, k, wf, { big: noise(2_000) });
    expect(made.statusCode, made.body).toBe(201);
    const sampleId = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
    expect((await putPin(k, wf, { pinned: noise(2_000) })).statusCode).toBe(200);
    await setLimit(org, await stored(ws));
    expect((await addSample(h, k, wf, { order: 1 })).statusCode).toBe(409);
    const delSample = await h.app.inject({
      method: 'DELETE',
      url: `/workflows/${wf}/samples/${sampleId}`,
      headers: k,
    });
    expect(delSample.statusCode, delSample.body).toBe(204);
    expect((await addSample(h, k, wf, { order: 1 })).statusCode).toBe(201);
    // Back at the limit, so the pin's removal is what makes the next room.
    await setLimit(org, await stored(ws));
    expect((await addSample(h, k, wf, { big: noise(1_500) })).statusCode).toBe(409);
    const delPin = await h.app.inject({
      method: 'DELETE',
      url: `/workflows/${wf}/pins/done`,
      headers: k,
    });
    expect(delPin.statusCode, delPin.body).toBe(204);
    expect((await addSample(h, k, wf, { big: noise(1_500) })).statusCode).toBe(201);
  });

  it('REQ-752: a run trigger at a spent storage limit still starts', async () => {
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws, [
      'workflows:read',
      'workflows:write',
      'runs:read',
      'runs:write',
    ]);
    const wf = await workflow(h, k, 'store_trigger');
    const pub = await h.app.inject({ method: 'POST', url: `/workflows/${wf}/publish`, headers: k });
    expect(pub.statusCode, pub.body).toBe(200);
    await setLimit(org, await stored(ws));
    const res = await h.app.inject({
      method: 'POST',
      url: `/workflows/${wf}/trigger`,
      headers: { ...k, ...JSON_TYPE },
      payload: JSON.stringify({ input: {} }),
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(String(res.headers['relay-plan-warning'] ?? '')).not.toContain('storage_bytes');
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
    // A new org: the api has no cached total for it, so the check has to read.
    const { org, ws } = await freshOrg();
    const full = await key(owner, ws);
    await base(h, full, 'kb_slow');
    await setLimit(org, 10_000_000);
    const before = await counts(ws);
    const res = await holdingSteps(() => upload(h, full, 'kb_slow', 'Refunds take five days.'));
    expect(res.statusCode, res.body).toBe(503);
    expect(refusal(res.body).code).toBe('database_busy');
    expect(res.headers['retry-after']).toBe('30');
    expect(await counts(ws)).toEqual(before);
  }, 20_000);

  it('REQ-752: a sample save, a pin or a capture whose storage read times out answers 503 and stores nothing', async () => {
    // A new org, never read: the first check reads and times out; the next two answer 503 too
    // (whether they scan again is the unit test's to show).
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws);
    const wf = await workflow(h, k, 'store_busy');
    const path = await openCapture(k, wf);
    await setLimit(org, 10_000_000);
    const before = await counts(ws);
    const [sample, pin, captured] = await holdingSteps(async () => [
      await addSample(h, k, wf, { order: 1 }),
      await putPin(k, wf, { sent: true }),
      await capture(path, { order: 7 }),
    ]);
    for (const res of [sample, pin, captured]) {
      expect(res.statusCode, res.body).toBe(503);
      expect(refusal(res.body).code).toBe('database_busy');
      expect(res.headers['retry-after']).toBe('30');
    }
    expect(await counts(ws)).toEqual(before);
    // The 503 rolled the capture's spend back too, so the address still works. This process
    // answers the org 503 for 30 s after a failed read, so the retry goes to another api process.
    const later = await owner.app.inject({
      method: 'POST',
      url: path,
      remoteAddress: '192.0.2.82',
      headers: JSON_TYPE,
      payload: JSON.stringify({ order: 8 }),
    });
    expect(later.statusCode, later.body).toBe(202);
  }, 40_000);

  it('REQ-752: the write transaction checks again after embedding, so a limit spent meanwhile is 409 and stores nothing', async () => {
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws);
    await base(h, k, 'kb_recheck');
    await setLimit(org, 10_000_000);
    const before = await counts(ws);
    const calls = embedCalls;
    // While the upload embeds, the org's limit drops to what it already stores.
    duringEmbed = async () => setLimit(org, await stored(ws));
    try {
      const res = await upload(h, k, 'kb_recheck', 'Refunds take five days.');
      expect(res.statusCode, res.body).toBe(409);
      expect(refusal(res.body).code).toBe('plan_limit_reached');
    } finally {
      duringEmbed = null;
    }
    // The first check passed, so it embedded; the second refused the write.
    expect(embedCalls).toBe(calls + 1);
    expect(await counts(ws)).toEqual(before);
  });

  it("REQ-752: a pin that replaces the step's pin counts only what it grows by", async () => {
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws);
    const wf = await workflow(h, k, 'store_repin');
    const first = await putPin(k, wf, { big: 'p'.repeat(2_000) });
    expect(first.statusCode, first.body).toBe(200);
    await setLimit(org, (await stored(ws)) + 500);
    const grown = { big: 'p'.repeat(2_000), more: 'q'.repeat(100) };
    // As a new sample the same data is refused: it would add its whole 2 KB.
    const asNew = await addSample(h, k, wf, grown);
    expect(asNew.statusCode, asNew.body).toBe(409);
    const repin = await putPin(k, wf, grown);
    expect(repin.statusCode, repin.body).toBe(200);
  });

  it('REQ-752: from 80% a sample update and a pin answer Relay-Plan-Warning', async () => {
    const { org, ws } = await freshOrg();
    const k = await key(owner, ws);
    const wf = await workflow(h, k, 'store_warn');
    const big = noise(2_000);
    const kept = await addSample(h, k, wf, { big });
    expect(kept.statusCode, kept.body).toBe(201);
    const keptId = z.object({ id: z.string() }).parse(JSON.parse(kept.body)).id;
    const limit = (await stored(ws)) + 600;
    await setLimit(org, limit);
    const updated = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${wf}/samples/${keptId}`,
      headers: { ...k, ...JSON_TYPE },
      payload: JSON.stringify({
        name: 'grown',
        data: { big, more: noise(100) },
        contains_personal_data: false,
      }),
    });
    expect(updated.statusCode, updated.body).toBe(200);
    const [, afterUpdate, max] = WARNING.exec(String(updated.headers['relay-plan-warning'])) ?? [];
    expect(Number(max)).toBe(limit);
    const pin = await putPin(k, wf, { sent: true });
    expect(pin.statusCode, pin.body).toBe(200);
    const [, afterPin, pinMax] = WARNING.exec(String(pin.headers['relay-plan-warning'])) ?? [];
    expect(Number(pinMax)).toBe(limit);
    // The pin's check starts from the update's bytes, counted in once it committed.
    expect(Number(afterPin)).toBeGreaterThan(Number(afterUpdate));
  });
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
