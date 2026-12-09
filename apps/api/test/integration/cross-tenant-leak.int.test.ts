import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { seedTwoTenants, type TenantSeed } from '../../../../test/harness/two-tenant.js';
import { z } from 'zod';
import { LEAK_MATRIX, paramValue, type LeakCase } from '../leak/leak-matrix.js';
import { methodOf, PRODUCTION_OPERATIONS } from '../leak/openapi-doc.js';
import { sampleRequest } from '../leak/sample-request.js';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';
import { FULL_PRODUCTION } from '../support/full-production.js';

// The cross-tenant API leak suite (REQ-760): every operation in openapi.production.json, called
// as tenant A with tenant B's ids, answers as the matrix says, shows nothing of B, and leaves B's
// rows as they were. Tenant A is the workspace the demo token serves, so this runs in single mode.

let h: ApiHarness;
let b: TenantSeed;

beforeAll(async () => {
  // A promotion export needs an environment name before it looks the workflow up.
  h = await startApi({ env: { ...FULL_PRODUCTION, RELAY_ENVIRONMENT: 'staging' } });
  ({ b } = await seedTwoTenants(h.tdb.pool));
  // The fixture's placeholder data key would stop A's own secret store from opening, so the
  // secret routes would answer 503 before reaching B's name. A gets a real key on first use.
  await h.tdb.pool.query(
    `BEGIN;
     DELETE FROM connection_versions WHERE workspace_id = 'ws_default';
     DELETE FROM connections WHERE workspace_id = 'ws_default';
     DELETE FROM secrets WHERE workspace_id = 'ws_default';
     DELETE FROM workspace_keys WHERE workspace_id = 'ws_default';
     COMMIT;`,
  );
}, 60_000);

afterAll(async () => {
  await h.close();
});

/** B's rows of every kind the fixture seeds, as text, so any change shows as a diff. */
async function snapshotB(): Promise<string> {
  const ws = b.workspaceId;
  const tables = [
    'workflows',
    'workflow_versions',
    'runs',
    'steps',
    'approvals',
    'jobs',
    'secrets',
    'connections',
    'connection_versions',
    'api_keys',
    'ai_budgets',
    'workspace_memberships',
  ];
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    const res = await h.tdb.pool.query(
      `SELECT to_jsonb(x) AS r FROM ${t} x WHERE workspace_id = $1`,
      [ws],
    );
    out[t] = res.rows.map((r: { r: unknown }) => JSON.stringify(r.r)).sort();
  }
  const org = await h.tdb.pool.query(
    `SELECT (SELECT to_jsonb(o) FROM organizations o WHERE id = $1) AS org,
            (SELECT to_jsonb(w) FROM workspaces w WHERE id = $2) AS ws,
            (SELECT jsonb_agg(m ORDER BY user_id) FROM org_memberships m WHERE org_id = $1) AS members,
            (SELECT to_jsonb(u) FROM users u WHERE id = $3) AS usr`,
    [b.orgId, ws, b.userId],
  );
  out['org'] = org.rows[0];
  return JSON.stringify(out);
}

/** Strings that would only be in an answer to A if B's data leaked into it. */
function markersOf(t: TenantSeed): string[] {
  return [
    t.orgId,
    t.workspaceId,
    t.userId,
    t.userEmail,
    t.apiKeyId,
    t.workflowId,
    t.runId,
    t.approvalId,
    t.secretName,
    t.connectionName,
  ];
}

function urlFor(op: string): string {
  const [, path = ''] = op.split(' ');
  return path.replace(/\{(\w+)\}/g, (_m, param: string) => {
    const v = paramValue(path, param, b);
    if (v === undefined) throw new Error(`${op}: no tenant B value for {${param}}`);
    return encodeURIComponent(v);
  });
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `{param}` in any string of an override becomes tenant B's value for it. */
function fill(v: unknown, path: string): unknown {
  if (typeof v === 'string') {
    return v.replace(/\{(\w+)\}/g, (m, p: string) => paramValue(path, p, b) ?? m);
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, path));
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, path)]));
  return v;
}

function merge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

async function call(op: string): Promise<{ status: number; body: string; url: string }> {
  const [, path = ''] = op.split(' ');
  const url = urlFor(op);
  const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
  const c = LEAK_MATRIX[op];
  const over = c?.kind === 'probe' || c?.kind === 'upsert' ? c : undefined;
  const payload =
    over?.body === undefined
      ? sampled.payload
      : JSON.stringify(merge(JSON.parse(sampled.payload ?? '{}'), fill(over.body, path)));
  const res = await h.app.inject({
    method: methodOf(op),
    url,
    query: { ...sampled.query, ...over?.query },
    headers: {
      ...sampled.headers,
      ...AUTH,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { payload }),
  });
  return { status: res.statusCode, body: res.body, url };
}

/** B's markers in the body, leaving out ones the request itself carried (an echoed path id). */
function leakedMarkers(body: string, url: string): string[] {
  const decoded = decodeURIComponent(url);
  return markersOf(b).filter((m) => body.includes(m) && !decoded.includes(m));
}

const cases = Object.entries(LEAK_MATRIX);
const byKind = (kind: LeakCase['kind']): [string, LeakCase][] =>
  cases.filter(([, c]) => c.kind === kind);

describe('cross-tenant API leak suite', () => {
  it('REQ-760: the fixture gave tenant B rows of every kind before any call', async () => {
    const snap = z.record(z.string(), z.unknown()).parse(JSON.parse(await snapshotB()));
    for (const t of ['workflows', 'runs', 'approvals', 'secrets', 'connections', 'api_keys']) {
      expect(snap[t], t).toHaveLength(1);
    }
  });

  it("REQ-760: the suite catches a leak: B's name in A's list fails the check", async () => {
    // A stand-in for a leaked row: a workflow in A's workspace that carries B's secret name.
    const canary = await insertWorkflow(h.tdb.pool, { workspaceId: 'ws_default', status: 'draft' });
    await h.tdb.pool.query('UPDATE workflows SET name = $1 WHERE id = $2', [b.secretName, canary]);
    try {
      const res = await call('GET /workflows');
      expect(res.status).toBe(200);
      expect(leakedMarkers(res.body, res.url)).toEqual([b.secretName]);
    } finally {
      await h.tdb.pool.query('DELETE FROM workflows WHERE id = $1', [canary]);
    }
  });

  it.each(byKind('probe'))(
    "REQ-760: %s with tenant B's ids answers not found and leaks nothing",
    async (op, c) => {
      const before = await snapshotB();
      const res = await call(op);
      const allowed = c.kind === 'probe' ? c.status : [404];
      expect(allowed, `${op} answered ${String(res.status)}: ${res.body.slice(0, 300)}`).toContain(
        res.status,
      );
      expect(leakedMarkers(res.body, res.url), op).toEqual([]);
      expect(await snapshotB(), op).toBe(before);
    },
  );

  it.each(byKind('list'))('REQ-760: %s lists none of tenant B', async (op) => {
    const res = await call(op);
    expect(res.status, `${op} ${res.body.slice(0, 300)}`).toBeLessThan(500);
    expect(leakedMarkers(res.body, res.url), op).toEqual([]);
  });

  it.each(byKind('write'))("REQ-760: %s leaves tenant B's rows alone", async (op) => {
    const before = await snapshotB();
    const res = await call(op);
    expect(res.status, `${op} ${res.body.slice(0, 300)}`).toBeLessThan(500);
    expect(leakedMarkers(res.body, res.url), op).toEqual([]);
    expect(await snapshotB(), op).toBe(before);
  });

  // Last, because each leaves A holding a row under one of B's names.
  it.each(byKind('upsert'))(
    "REQ-760: %s under tenant B's name makes A's own row and leaves B's alone",
    async (op) => {
      const before = await snapshotB();
      const res = await call(op);
      expect(res.status, `${op} ${res.body.slice(0, 300)}`).toBeLessThan(500);
      expect(leakedMarkers(res.body, res.url), op).toEqual([]);
      expect(await snapshotB(), op).toBe(before);
    },
  );
});
