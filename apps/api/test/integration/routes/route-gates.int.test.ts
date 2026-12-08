import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiRouteGates, API_KEY_SCOPES, ErrorBody, type WorkspaceRole } from '@relay/contract';
import {
  createAccessRepository,
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-501 part two, D-1679: a route change is scored on its route's eval gate before the gateway
// stores it. Two finished runs of the gate's suite go with the save: one on the version it
// replaces, one on a version (here of a candidate route) with exactly the new steps. A drop past
// the gate is refused unless overridden with a reason, which is audited. The gateway here is a
// stand-in for its admin API's route history and save.

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const AT = '2026-12-08T00:00:00.000Z';
const OLD = {
  connectionId: '0b9f3c56-1d2e-4f6a-8b7c-9d0e1f2a3b4c',
  model: 'gpt-6-luna',
  timeoutMs: 30_000,
  fallback: false,
};
const NEW = { ...OLD, model: 'gpt-6-mini' };
const v = (alias: string, version: number, steps: object[], retired = false) => ({
  alias,
  version,
  steps,
  retired,
  createdAt: AT,
});
const HISTORY: Record<string, { alias: string; versions: object[] }> = {
  triage: { alias: 'triage', versions: [v('triage', 3, [OLD]), v('triage', 2, [OLD])] },
  'triage-next': { alias: 'triage-next', versions: [v('triage-next', 1, [NEW])] },
};

interface FakeGateway {
  readonly url: string;
  readonly saves: { url: string; body: unknown }[];
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, JSON_TYPE).end(JSON.stringify(body));
};

async function fakeGateway(): Promise<FakeGateway> {
  const saves: FakeGateway['saves'] = [];
  const base = `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/routes/`;
  const reply = (req: IncomingMessage, body: string, res: ServerResponse): void => {
    const path = (req.url ?? '').slice(base.length);
    const alias = path.replace(/\/retire$/, '');
    if (req.method === 'POST') {
      saves.push({ url: req.url ?? '', body: JSON.parse(body) });
      const retired = path.endsWith('/retire');
      json(res, 200, {
        route: v(alias, 4, retired ? [] : [NEW], retired),
        previousVersion: 3,
        changes: [],
      });
      return;
    }
    const history = HISTORY[alias];
    if (history === undefined) json(res, 404, { error: { code: 'not_found', message: 'none' } });
    else json(res, 200, history);
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      reply(req, Buffer.concat(chunks).toString(), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind');
  return {
    saves,
    url: `http://127.0.0.1:${String(addr.port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `route-gates-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

const CASES = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
  id,
  input: { s: id },
  expected: { category: 'billing' },
}));
const SUITE = {
  expectedVersion: 0,
  prompt: 'Classify {{trigger.body.s}}',
  output_schema: {
    type: 'object',
    properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  },
  model: null,
  cases: CASES,
};

describe('route gates (REQ-501 part two)', () => {
  let h: ApiHarness;
  let off: ApiHarness;
  let gw: FakeGateway;
  let admin: Record<string, string>;
  let viewer: Record<string, string>;
  let gatesVersion = 0;

  /** A finished run of `suite` on `route` at `version`, passing the first `passed` cases. */
  async function finishedRun(
    route: string | null,
    version: number | null,
    passed: number,
    opts: { suite?: string; state?: string; suiteVersion?: number } = {},
  ): Promise<string> {
    const id = `evr_${randomUUID()}`;
    const state = opts.state ?? 'succeeded';
    await h.tdb.pool.query(
      `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total,
                              route, route_version, state, finished_at)
       VALUES ($1, $2, $3, $7, NULL, 5, $4, $5, $6, CASE WHEN $6 = 'queued' THEN NULL ELSE now() END)`,
      [
        id,
        DEFAULT_WORKSPACE_ID,
        opts.suite ?? 'triage-suite',
        route,
        version,
        state,
        opts.suiteVersion ?? 1,
      ],
    );
    for (const [i, c] of CASES.entries()) {
      const pass = i < passed;
      await h.tdb.pool.query(
        `INSERT INTO eval_results (run_id, workspace_id, case_index, case_id, outcome, output,
           mismatched, error_code, model_returned, prompt_tokens, completion_tokens, cost_micros,
           latency_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'm', 1, 1, 0, 10)`,
        [
          id,
          DEFAULT_WORKSPACE_ID,
          i,
          c.id,
          pass ? 'pass' : 'fail',
          JSON.stringify({ category: pass ? 'billing' : 'bug' }),
          pass ? [] : ['category'],
        ],
      );
    }
    return id;
  }

  const save = (body: object, headers = admin) =>
    h.app.inject({
      method: 'POST',
      url: '/ai/routes/triage',
      headers: { ...headers, ...JSON_TYPE },
      payload: JSON.stringify(body),
    });
  const putGates = async (gates: object, headers = admin) => {
    const res = await h.app.inject({
      method: 'PUT',
      url: '/ai/route-gates',
      headers: { ...headers, ...JSON_TYPE },
      payload: JSON.stringify({ gates, version: gatesVersion }),
    });
    if (res.statusCode === 200) gatesVersion = AiRouteGates.parse(res.json()).version;
    return res;
  };

  beforeAll(async () => {
    gw = await fakeGateway();
    const env = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: gw.url,
      AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
      AI_GATEWAY_TIMEOUT_MS: '500',
    };
    [h, off] = await Promise.all([
      startApi({ env: { ...env, RELAY_EVAL_SUITES: 'true' } }),
      startApi({ env }),
    ]);
    admin = await member(h, 'admin');
    viewer = await member(h, 'viewer');
    const seen = new Set<string>();
    for (const name of ['triage-suite', 'other-suite', 'triage-suite']) {
      const saved = await h.app.inject({
        method: 'POST',
        url: `/ai/eval-suites/${name}`,
        headers: { ...admin, ...JSON_TYPE },
        // The second save of triage-suite is its version 2.
        payload: JSON.stringify(
          name === 'triage-suite' && seen.has(name)
            ? { ...SUITE, expectedVersion: 1, prompt: 'Label {{trigger.body.s}}' }
            : SUITE,
        ),
      });
      expect(saved.statusCode, saved.body).toBe(201);
      seen.add(name);
    }
  });
  afterAll(async () => {
    await Promise.all([h.close(), off.close()]);
    await gw.close();
  });

  it('REQ-501: an admin sets a gate on a known suite, members read it, and it is audited', async () => {
    const empty = await h.app.inject({ url: '/ai/route-gates', headers: viewer });
    expect(AiRouteGates.parse(empty.json())).toEqual({ gates: {}, version: 0 });
    expect(
      (await putGates({ triage: { suite: 'triage-suite', max_drop_points: 5 } }, viewer))
        .statusCode,
    ).toBe(403);
    const unknown = await putGates({ triage: { suite: 'ghost', max_drop_points: 5 } });
    expect(unknown.statusCode).toBe(400);
    expect(errorOf(unknown.body)).toMatchObject({ details: [{ path: 'body.gates.triage.suite' }] });
    expect(
      (await putGates({ triage: { suite: 'triage-suite', max_drop_points: 101 } })).statusCode,
    ).toBe(400);
    const set = await putGates({ triage: { suite: 'triage-suite', max_drop_points: 10 } });
    expect(set.statusCode, set.body).toBe(200);
    expect(AiRouteGates.parse(set.json())).toEqual({
      gates: { triage: { suite: 'triage-suite', max_drop_points: 10 } },
      version: 1,
    });
    const stale = await h.app.inject({
      method: 'PUT',
      url: '/ai/route-gates',
      headers: { ...admin, ...JSON_TYPE },
      payload: JSON.stringify({ gates: {}, version: 0 }),
    });
    expect(stale.statusCode).toBe(409);
    const audit = await h.tdb.pool.query<{ summary: unknown }>(
      `SELECT summary FROM audit_events WHERE action = 'ai_route_gates_changed'`,
    );
    expect(audit.rows).toEqual([
      {
        summary: { before: {}, after: { triage: { suite: 'triage-suite', max_drop_points: 10 } } },
      },
    ]);
  });

  it('REQ-501: a gated change with no evidence or override is refused before the gateway hears of it', async () => {
    const before = gw.saves.length;
    const res = await save({ steps: [NEW], expectedVersion: 3 });
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res.body).code).toBe('route_eval_required');
    expect(gw.saves.length).toBe(before);
  });

  it('REQ-501: a change within the gate saves with only the steps sent on, and its audit row names the evidence', async () => {
    // 4/5 before, 4/5 on the new steps: no drop.
    const base = await finishedRun('triage', 3, 4);
    const head = await finishedRun('triage-next', 1, 4);
    const res = await save({
      steps: [NEW],
      expectedVersion: 3,
      evidence: { base_run: base, head_run: head },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(gw.saves.at(-1)).toEqual({
      url: `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/routes/triage`,
      body: { steps: [NEW], expectedVersion: 3 },
    });
    const audit = await h.tdb.pool.query<{ summary: { gate?: unknown } }>(
      `SELECT summary FROM audit_events
        WHERE action = 'ai_route_changed' AND summary #>> '{gate,base_run}' = $1`,
      [base],
    );
    expect(audit.rows[0]?.summary.gate).toEqual({
      outcome: 'passed',
      suite: 'triage-suite',
      base_run: base,
      head_run: head,
      delta_points: 0,
      max_drop_points: 10,
    });
  });

  it('REQ-501: a drop past the gate is 409 with the drop, and an override with a reason saves it and is audited', async () => {
    // 5/5 before, 3/5 after: 40 points down against a gate of 10.
    const base = await finishedRun('triage', 3, 5);
    const head = await finishedRun('triage-next', 1, 3);
    const before = gw.saves.length;
    const refused = await save({
      steps: [NEW],
      expectedVersion: 3,
      evidence: { base_run: base, head_run: head },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    const error = errorOf(refused.body);
    expect(error.code).toBe('route_eval_below_threshold');
    expect(error.details?.[0]?.path).toBe('evidence');
    expect(error.details?.[0]?.message).toContain(
      'fell 40 points over 5 cases; the gate allows 10',
    );
    expect(gw.saves.length).toBe(before);

    const forced = await save({
      steps: [NEW],
      expectedVersion: 3,
      override: { reason: 'vendor deprecates gpt-6-luna on Friday' },
    });
    expect(forced.statusCode, forced.body).toBe(200);
    expect(gw.saves.at(-1)?.body).toEqual({ steps: [NEW], expectedVersion: 3 });
    const audit = await h.tdb.pool.query<{ summary: unknown }>(
      `SELECT summary FROM audit_events WHERE action = 'ai_route_gate_overridden'`,
    );
    expect(audit.rows).toEqual([
      {
        summary: {
          route: 'triage',
          version: 4,
          suite: 'triage-suite',
          max_drop_points: 10,
          reason: 'vendor deprecates gpt-6-luna on Friday',
        },
      },
    ]);
    const changed = await h.tdb.pool.query<{ summary: { gate?: unknown } }>(
      `SELECT summary FROM audit_events
        WHERE action = 'ai_route_changed' AND summary #>> '{gate,outcome}' = 'overridden'`,
    );
    expect(changed.rows.map((r) => r.summary.gate)).toEqual([
      {
        outcome: 'overridden',
        suite: 'triage-suite',
        max_drop_points: 10,
        reason: 'vendor deprecates gpt-6-luna on Friday',
      },
    ]);
    // A blank reason is no reason.
    expect(
      (await save({ steps: [NEW], expectedVersion: 3, override: { reason: '  ' } })).statusCode,
    ).toBe(400);
  });

  it('REQ-501: a drop of exactly the gate passes', async () => {
    await putGates({ triage: { suite: 'triage-suite', max_drop_points: 20 } });
    // 3/5 to 2/5: 20 points, which floats as 19.999...; the gate reads it as 20.
    const base = await finishedRun('triage', 3, 3);
    const head = await finishedRun('triage-next', 1, 2);
    const res = await save({
      steps: [NEW],
      expectedVersion: 3,
      evidence: { base_run: base, head_run: head },
    });
    expect(res.statusCode, res.body).toBe(200);
    await putGates({ triage: { suite: 'triage-suite', max_drop_points: 10 } });
  });

  it('REQ-501: evidence that is unknown, unfinished, of another suite, or on the wrong versions is 422 naming the run', async () => {
    const good = await finishedRun('triage', 3, 4);
    const head = await finishedRun('triage-next', 1, 4);
    const cases: [object, string][] = [
      [{ base_run: `evr_${randomUUID()}`, head_run: head }, 'evidence.base_run'],
      [
        { base_run: good, head_run: await finishedRun('triage-next', 1, 4, { state: 'queued' }) },
        'evidence.head_run',
      ],
      [
        {
          base_run: good,
          head_run: await finishedRun('triage-next', 1, 4, { suite: 'other-suite' }),
        },
        'evidence.head_run',
      ],
      // A base on an older version than the one this change replaces.
      [{ base_run: await finishedRun('triage', 2, 4), head_run: head }, 'evidence.base_run'],
      // A head whose route version has other steps than the change.
      [{ base_run: good, head_run: await finishedRun('triage', 3, 4) }, 'evidence.head_run'],
      // A head of another suite version: its cases could be easier.
      [
        {
          base_run: good,
          head_run: await finishedRun('triage-next', 1, 4, { suiteVersion: 2 }),
        },
        'evidence.head_run',
      ],
      // A head that never pinned a route.
      [{ base_run: good, head_run: await finishedRun(null, null, 4) }, 'evidence.head_run'],
    ];
    for (const [evidence, path] of cases) {
      const res = await save({ steps: [NEW], expectedVersion: 3, evidence });
      expect(res.statusCode, res.body).toBe(422);
      expect(errorOf(res.body)).toMatchObject({
        code: 'invalid_route_evidence',
        details: [{ path }],
      });
    }
    const noVersion = await save({ steps: [NEW], evidence: { base_run: good, head_run: head } });
    expect(noVersion.statusCode).toBe(422);
    expect(errorOf(noVersion.body)).toMatchObject({ details: [{ path: 'expectedVersion' }] });
  });

  it('REQ-501: a revert scored on an earlier version of the same route passes', async () => {
    // Version 2 has the old steps; going back to them is scored on a run of version 2.
    const base = await finishedRun('triage', 3, 4);
    const head = await finishedRun('triage', 2, 4);
    const res = await save({
      steps: [OLD],
      expectedVersion: 3,
      evidence: { base_run: base, head_run: head },
    });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('REQ-501: a gate row this version cannot read refuses gated saves instead of letting them through', async () => {
    await h.tdb.pool.query(
      `UPDATE workspace_settings SET value = '{"gates": 5}' WHERE key = 'ai_route_gates'`,
    );
    const before = gw.saves.length;
    const res = await save({ steps: [NEW], expectedVersion: 3 });
    expect(res.statusCode).toBe(500);
    expect(gw.saves.length).toBe(before);
    // Saving the gates again repairs it.
    expect(
      (await putGates({ triage: { suite: 'triage-suite', max_drop_points: 10 } })).statusCode,
    ).toBe(200);
    expect((await save({ steps: [NEW], expectedVersion: 3 })).statusCode).toBe(409);
  });

  it('REQ-501: at most 100 gates, API keys may not touch them, and retiring a gated route is never gated', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [
        `r${String(i)}`,
        { suite: 'triage-suite', max_drop_points: 1 },
      ]),
    );
    expect((await putGates(many)).statusCode).toBe(400);
    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_routegate01',
      name: 'all',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: [...API_KEY_SCOPES],
      createdByUserId: null,
      expiresAt: null,
    });
    const key = { authorization: `Bearer ${minted.key}` };
    expect((await h.app.inject({ url: '/ai/route-gates', headers: key })).statusCode).toBe(403);
    expect((await putGates({}, key)).statusCode).toBe(403);
    const retire = await h.app.inject({
      method: 'POST',
      url: '/ai/routes/triage/retire',
      headers: { ...admin, ...JSON_TYPE },
      payload: JSON.stringify({ expectedVersion: 3 }),
    });
    expect(retire.statusCode, retire.body).toBe(200);
  });

  it('REQ-501: with eval suites off there are no gates: the routes are 404 and a save takes no evidence', async () => {
    const offAdmin = await member(off, 'admin');
    expect((await off.app.inject({ url: '/ai/route-gates', headers: offAdmin })).statusCode).toBe(
      404,
    );
    const res = await off.app.inject({
      method: 'POST',
      url: '/ai/routes/triage',
      headers: { ...offAdmin, ...JSON_TYPE },
      payload: JSON.stringify({ steps: [NEW], expectedVersion: 3, override: { reason: 'x' } }),
    });
    expect(res.statusCode).toBe(400);
  });

  it('REQ-501: an ungated route and a brand-new gated route save as before', async () => {
    await putGates({ other: { suite: 'triage-suite', max_drop_points: 0 } });
    const before = gw.saves.length;
    expect((await save({ steps: [NEW], expectedVersion: 3 })).statusCode).toBe(200);
    await putGates({ triage: { suite: 'triage-suite', max_drop_points: 0 } });
    expect((await save({ steps: [NEW], expectedVersion: 0 })).statusCode).toBe(200);
    expect(gw.saves.length).toBe(before + 2);
  });
});
