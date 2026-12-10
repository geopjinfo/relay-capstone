import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { seedTwoTenants } from '../../../../test/harness/two-tenant.js';
import { z } from 'zod';
import { LEAK_MATRIX, paramValue, type LeakCase } from '../leak/leak-matrix.js';
import { methodOf, PRODUCTION_OPERATIONS } from '../leak/openapi-doc.js';
import { sampleRequest } from '../leak/sample-request.js';
import { sessionFor } from '../leak/session.js';
import {
  extraIds,
  ORG_SETTING_KEY,
  seedLeakExtras,
  SETTING_KEY,
  type LeakTenant,
} from '../leak/seed-extras.js';
import { setTenancyMode } from '../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../support/api-harness.js';
import { FULL_PRODUCTION_MULTI } from '../support/full-production.js';

// The cross-tenant API leak suite (REQ-760): every operation in openapi.production.json, called
// as tenant A with tenant B's ids, answers as the matrix says, shows nothing of B, and leaves B's
// rows as they were. It runs in multi mode, where B's workspace is served by the same api, and A
// calls as its owner's session, so routes a key or the demo token can't reach are probed too.

let h: ApiHarness;
let a: LeakTenant;
let b: LeakTenant;
let auth: Record<string, string>;
let authB: Record<string, string>;

beforeAll(async () => {
  setTenancyMode('multi');
  // A promotion export needs an environment name before it looks the workflow up. The env lists
  // an operator no tenant is, so the operator routes are registered and probed (REQ-780).
  h = await startApi({
    env: { ...FULL_PRODUCTION_MULTI, RELAY_ENVIRONMENT: 'staging' },
    // Registers the compile routes; a probe must 404 before anything is compiled.
    compile: () => Promise.resolve({ kind: 'failed', errors: [], attempts: 1 }),
  });
  const seeded = await seedTwoTenants(h.tdb.pool);
  b = await seedLeakExtras(h.tdb.pool, seeded.b);
  auth = await sessionFor(h.db, seeded.a.userId, seeded.a.workspaceId);
  authB = await sessionFor(h.db, seeded.b.userId, seeded.b.workspaceId);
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
  // A's own parents for the nested probes, so B's child ids are tried under A's parent too.
  a = await seedLeakExtras(h.tdb.pool, seeded.a, { webhook: false });
  const hook = await h.app.inject({
    method: 'POST',
    url: '/webhooks',
    headers: { ...auth, 'content-type': 'application/json' },
    payload: JSON.stringify({ url: 'https://a.example.com/hook', event_types: ['run.succeeded'] }),
  });
  expect(hook.statusCode, hook.body).toBe(201);
  a = { ...a, webhookId: z.object({ id: z.string() }).parse(JSON.parse(hook.body)).id };
  // B's setting values go through the api, so they carry a history a rollback can name.
  for (const [url, value] of [
    [`/settings/runtime/${SETTING_KEY}`, b.settingValue],
    [`/settings/org/${ORG_SETTING_KEY}`, b.orgSettingValue],
  ] as const) {
    const res = await h.app.inject({
      method: 'PUT',
      url,
      headers: { ...authB, 'content-type': 'application/json' },
      payload: JSON.stringify({ version: 0, value }),
    });
    expect(res.statusCode, `${url} ${res.body}`).toBe(200);
  }
}, 60_000);

afterAll(async () => {
  setTenancyMode('single');
  await h.close();
});

/**
 * Every row of B's workspace, org and user, as text, so any change shows. Tables come from the
 * catalog, keyed by workspace_id, else org_id, else user_id (REQ-703), so a new table is covered.
 */
async function snapshotB(): Promise<string> {
  const tables = (
    await h.tdb.pool.query<{ relname: string; col: string }>(
      `SELECT c.relname,
              (array_agg(a.attname ORDER BY array_position(ARRAY['workspace_id', 'org_id', 'user_id'], a.attname::text)))[1] AS col
       FROM pg_class c
       JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
         AND a.attname IN ('workspace_id', 'org_id', 'user_id')
       WHERE c.relnamespace = current_schema()::regnamespace
         AND c.relkind IN ('r', 'p') AND NOT c.relispartition
         -- B's own session is touched when B signs in for the control test, never by A.
         AND c.relname <> 'sessions'
       GROUP BY c.relname
       ORDER BY 1`,
    )
  ).rows;
  const keyOf: Record<string, string> = {
    workspace_id: b.workspaceId,
    org_id: b.orgId,
    user_id: b.userId,
  };
  const out: Record<string, unknown> = {};
  for (const { relname, col } of tables) {
    const res = await h.tdb.pool.query(
      `SELECT to_jsonb(x) AS r FROM ${relname} x WHERE ${col} = $1`,
      [keyOf[col]],
    );
    out[relname] = res.rows.map((r: { r: unknown }) => JSON.stringify(r.r)).sort();
  }
  const own = await h.tdb.pool.query(
    `SELECT (SELECT to_jsonb(o) FROM organizations o WHERE id = $1) AS org,
            (SELECT to_jsonb(u) FROM users u WHERE id = $2) AS usr`,
    [b.orgId, b.userId],
  );
  out['own'] = own.rows[0];
  return JSON.stringify(out);
}

/** Strings that would only be in an answer to A if B's data leaked into it. */
function markersOf(t: LeakTenant): string[] {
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
    // A document's id is a small serial number, which any answer can hold by chance.
    ...extraIds(t).filter((id) => id !== t.kbDocumentId),
    String(t.settingValue),
    String(t.orgSettingValue),
  ];
}

function urlFor(op: string, parent: LeakTenant | null = null): string {
  const [, path = ''] = op.split(' ');
  let first = true;
  return path.replace(/\{(\w+)\}/g, (_m, param: string) => {
    // A nested probe can name A's own parent, so only B's child id is foreign.
    const from = first && parent !== null ? parent : b;
    first = false;
    const v = paramValue(path, param, from);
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

async function call(
  op: string,
  parent: LeakTenant | null = null,
): Promise<{ status: number; body: string; sent: string }> {
  const [, path = ''] = op.split(' ');
  const url = urlFor(op, parent);
  const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
  const c = LEAK_MATRIX[op];
  const over = c?.kind === 'exempt' || c?.kind === 'unseeded' ? undefined : c;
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
      ...auth,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { payload }),
  });
  // What the request carried, so an answer that echoes it isn't counted as a leak.
  return {
    status: res.statusCode,
    body: res.body,
    sent: `${decodeURIComponent(url)} ${payload ?? ''}`,
  };
}

/** B's markers in the body, leaving out ones the request itself carried (an echoed id). */
function leakedMarkers(body: string, sent: string): string[] {
  return markersOf(b).filter((m) => body.includes(m) && !sent.includes(m));
}

const cases = Object.entries(LEAK_MATRIX);
const byKind = (kind: LeakCase['kind']): [string, LeakCase][] =>
  cases.filter(([, c]) => c.kind === kind);

// These read B's row against a second one this suite doesn't make (a second run or version).
const NEEDS_MORE = new Set(['GET /ai/eval-runs/{id}/compare', 'GET /integrations/{name}/diff']);

// Path parameters that are the same for both tenants (the fixture's step, node and version 1).
const SHARED_PARAMS = new Set(['stepSeq', 'nodeId', 'version']);

// Children named by the caller under its own workflow: under A's workflow, B's name is just a
// name A may use for its own test case or binding, so these are upserts there, not probes.
const NAMED_BY_CALLER =
  /^\/workflows\/\{workflowId\}\/(test-cases\/\{name\}|secret-bindings\/\{tenant\})$/;

/** Probes naming a child under a parent, where the child's id is B's own. */
const nestedProbes = byKind('probe').filter(([op]) => {
  const [, path = ''] = op.split(' ');
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '');
  return (
    params.length > 1 &&
    params.slice(1).some((p) => !SHARED_PARAMS.has(p)) &&
    !NAMED_BY_CALLER.test(path)
  );
});

const ErrorBody = z.object({ error: z.object({ code: z.string() }) });

function errorCode(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const ok = ErrorBody.safeParse(parsed);
  return ok.success ? ok.data.error.code : undefined;
}

/** Calls `op` and checks its answer, its body and B's rows; the matrix says what's allowed. */
async function check(op: string, c: LeakCase, parent: LeakTenant | null = null): Promise<void> {
  // A 404 from a route that was never registered would pass a probe without testing anything.
  const [method = 'GET', path = ''] = op.split(' ');
  expect(
    h.app.hasRoute({ method, url: path.replace(/\{(\w+)\}/g, ':$1') }),
    `${op} is registered`,
  ).toBe(true);
  const before = await snapshotB();
  const res = await call(op, parent);
  const said = `${op} answered ${String(res.status)}: ${res.body.slice(0, 300)}`;
  const allowed = c.kind === 'exempt' || c.kind === 'unseeded' ? undefined : c.status;
  if (allowed !== undefined) expect(allowed, said).toContain(res.status);
  else if (c.kind === 'probe') expect(res.status, said).toBe(404);
  else expect(res.status >= 200 && res.status < 300, said).toBe(true);
  // Only the lookup's own not-found counts, not a disabled feature or a missing route.
  if (res.status === 404) expect(errorCode(res.body), said).toBe('not_found');
  expect(leakedMarkers(res.body, res.sent), op).toEqual([]);
  expect(await snapshotB(), op).toBe(before);
}

/** The same id in the same format, changed in its last six letters or digits, so no row has it. */
function unknownLike(id: string): string {
  const chars = Array.from(id);
  let left = 6;
  for (let i = chars.length - 1; i >= 0 && left > 0; i--) {
    const ch = chars[i] ?? '';
    if (/[0-9]/.test(ch)) chars[i] = String((Number(ch) + 3) % 10);
    else if (/[a-f]/.test(ch)) chars[i] = 'abcdef'[('abcdef'.indexOf(ch) + 3) % 6] ?? ch;
    else if (/[g-z]/.test(ch))
      chars[i] = ch === 'z' ? 'g' : String.fromCharCode(ch.charCodeAt(0) + 1);
    else continue;
    left--;
  }
  return chars.join('');
}

/** Calls a GET probe with every id of `t`'s in its path changed to one no tenant holds. */
async function callUnknown(
  op: string,
  t: LeakTenant = b,
): Promise<{ status: number; body: string; swaps: [string, string][] }> {
  const [, path = ''] = op.split(' ');
  const swaps: [string, string][] = [];
  const url = path.replace(/\{(\w+)\}/g, (_m, param: string) => {
    const v = paramValue(path, param, t) ?? '';
    if (SHARED_PARAMS.has(param)) return encodeURIComponent(v);
    const other = unknownLike(v);
    if (other === v) throw new Error(`${op}: {${param}} ${v} has nothing to change`);
    swaps.push([other, v]);
    return encodeURIComponent(other);
  });
  const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
  const res = await h.app.inject({
    url,
    query: sampled.query,
    headers: { ...sampled.headers, ...auth },
  });
  return { status: res.statusCode, body: res.body, swaps };
}

/** Whether an unknown id's answer, with the id put back, is the answer to the real one. */
function sameAnswer(
  seen: { status: number; body: string },
  unknown: { status: number; body: string; swaps: [string, string][] },
): boolean {
  let body = unknown.body;
  for (const [other, real] of unknown.swaps) body = body.replaceAll(other, real);
  return unknown.status === seen.status && body === seen.body;
}

/** List filters that take an id or name, set to tenant B's. */
const FILTERS: Record<string, (t: LeakTenant) => string> = {
  workflowId: (t) => t.workflowId,
  workflow_id: (t) => t.workflowId,
  runId: (t) => t.runId,
  run_id: (t) => t.runId,
  idPrefix: (t) => t.runId.slice(0, 12),
  actorId: (t) => t.userId,
  targetId: (t) => t.workflowId,
  decider: (t) => t.userEmail,
  project_id: (t) => t.projectId,
};

const OpParams = z.looseObject({
  parameters: z.array(z.looseObject({ in: z.string(), name: z.string() })).optional(),
});

/** Each GET list, once per filter it takes that can name B's rows. */
const filteredLists = cases.flatMap(([op, c]) => {
  if (c.kind !== 'list' || !op.startsWith('GET ')) return [];
  const spec = OpParams.parse(PRODUCTION_OPERATIONS.get(op));
  const params = (spec.parameters ?? []).flatMap((p) =>
    p.in === 'query' && p.name in FILTERS ? [p.name] : [],
  );
  return params.map((p): [string, string] => [op, p]);
});

const gets = (kind: LeakCase['kind']): [string, LeakCase][] =>
  byKind(kind).filter(([op]) => op.startsWith('GET '));

// REQ-762 part two: what an answer says beyond its rows. Before REQ-760's writes, so no name of B's
// is yet A's own row too.
describe('side-channel suite, API answers', { shuffle: false }, () => {
  it.each(gets('probe'))(
    "REQ-762: %s answers B's id exactly as it answers an id no one holds",
    async (op) => {
      const seen = await call(op);
      const unknown = await callUnknown(op);
      expect(sameAnswer(seen, unknown), `${op}: ${seen.body.slice(0, 200)}`).toBe(true);
    },
  );

  it('REQ-762: the error check catches an answer that differs for an id that exists', async () => {
    // A's own run is found and a changed id isn't, so the check must tell them apart.
    const own = await h.app.inject({ url: `/runs/${encodeURIComponent(a.runId)}`, headers: auth });
    const unknown = await callUnknown('GET /runs/{runId}', a);
    expect(own.statusCode).toBe(200);
    expect(sameAnswer({ status: own.statusCode, body: own.body }, unknown)).toBe(false);
  });
});

// The matrix calls the operator routes as A, an owner of another org; the org's own owner and
// its API key must hear the same not-found answer, and change nothing (REQ-780).
describe('operator routes', { shuffle: false }, () => {
  const operatorOps = cases.filter(([op]) => op.split(' ')[1]?.startsWith('/operator/') === true);

  it.each(operatorOps)(
    "REQ-780: %s answers B's own owner session and B's API key as a route that doesn't exist",
    async (op) => {
      const method = methodOf(op);
      const url = urlFor(op);
      const before = await snapshotB();
      for (const headers of [authB, { authorization: `Bearer ${b.apiKeyToken}` }]) {
        const res = await h.app.inject({ method, url, headers });
        const said = `${op} answered ${String(res.statusCode)}: ${res.body}`;
        expect(res.statusCode, said).toBe(404);
        expect(JSON.parse(res.body), said).toEqual({
          error: { code: 'not_found', message: `No route for ${method} ${url}` },
        });
      }
      expect(await snapshotB(), op).toBe(before);
    },
  );
});

// In order: upserts must come last, since each leaves A holding a row under one of B's names.
describe('cross-tenant API leak suite', { shuffle: false }, () => {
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
      expect(leakedMarkers(res.body, res.sent)).toEqual([b.secretName]);
    } finally {
      await h.tdb.pool.query('DELETE FROM workflows WHERE id = $1', [canary]);
    }
  });

  it('REQ-760: tenant B reads each of its own seeded resources a GET probe names, so the ids are real', async () => {
    // Only routes naming a row seeded here; the fixture's own rows are checked by REQ-704.
    const seededIds = new Set(extraIds(b));
    const missed: string[] = [];
    for (const [op] of byKind('probe')) {
      if (!op.startsWith('GET ') || NEEDS_MORE.has(op)) continue;
      const [, path = ''] = op.split(' ');
      const ids = [...path.matchAll(/\{(\w+)\}/g)].map((m) => paramValue(path, m[1] ?? '', b));
      if (!ids.some((id) => id !== undefined && seededIds.has(id))) continue;
      const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
      const res = await h.app.inject({
        url: urlFor(op),
        query: sampled.query,
        headers: { ...sampled.headers, ...authB },
      });
      if (res.statusCode !== 200) {
        missed.push(`${op} ${String(res.statusCode)} ${res.body.slice(0, 160)}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it.each(byKind('probe'))(
    "REQ-760: %s with tenant B's ids answers not found and leaks nothing",
    check,
  );
  it.each(nestedProbes)(
    "REQ-760: %s with A's own parent and tenant B's child answers not found and leaks nothing",
    (op, c) => check(op, c, a),
  );
  it.each(byKind('list'))('REQ-760: %s lists none of tenant B', check);
  it.each(byKind('write'))("REQ-760: %s leaves tenant B's rows alone", check);
  it.each(byKind('upsert'))(
    "REQ-760: %s under tenant B's name makes A's own row and leaves B's alone",
    check,
  );
});

// After REQ-760: a filtered read is audited with its filter, so it would put B's ids in A's log.
describe('side-channel suite, filters and caches', { shuffle: false }, () => {
  it.each(filteredLists)("REQ-762: %s filtered by B's %s lists none of B", async (op, param) => {
    const [, path = ''] = op.split(' ');
    const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
    const value = FILTERS[param]?.(b) ?? '';
    const res = await h.app.inject({
      url: path,
      query: { ...sampled.query, [param]: value },
      headers: { ...sampled.headers, ...auth },
    });
    const said = `${op}?${param} answered ${String(res.statusCode)}: ${res.body.slice(0, 300)}`;
    // A filter value the route won't take is refused before any read, which leaks nothing.
    expect([200, 400], said).toContain(res.statusCode);
    expect(leakedMarkers(res.body, value), said).toEqual([]);
  });

  it("REQ-762: after A fills the api's caches through every list, B's lists show none of A", async () => {
    for (let pass = 0; pass < 2; pass++) {
      for (const [op] of gets('list')) {
        const [, path = ''] = op.split(' ');
        const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
        await h.app.inject({
          url: path,
          query: sampled.query,
          headers: { ...sampled.headers, ...auth },
        });
      }
    }
    // Only A's own: both tenants' setting values are the seed's same constants.
    const bMarkers = new Set(markersOf(b));
    const aMarkers = markersOf(a).filter((m) => !bMarkers.has(m));
    const found: string[] = [];
    for (const [op] of gets('list')) {
      const [, path = ''] = op.split(' ');
      const sampled = sampleRequest(PRODUCTION_OPERATIONS.get(op));
      const res = await h.app.inject({
        url: path,
        query: sampled.query,
        headers: { ...sampled.headers, ...authB },
      });
      for (const m of aMarkers) if (res.body.includes(m)) found.push(`${op}: ${m}`);
    }
    expect(found).toEqual([]);
  });
});
