import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  EvalSuite,
  EvalSuiteList,
  EvalSuiteVersions,
  type WorkspaceRole,
} from '@relay/contract';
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

// REQ-283 part one, D-1671: a workspace's eval suites at /ai/eval-suites, saved as append-only
// versions of a prompt, an output_schema, a model and labelled cases.

let prod: ApiHarness;
let noFlag: ApiHarness;
let graded: ApiHarness;
let editor: Record<string, string>;
let editorId: string;
let viewer: Record<string, string>;

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole) {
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
    email: `evals-${randomUUID()}@example.com`,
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
  return {
    userId: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

beforeAll(async () => {
  [prod, noFlag, graded] = await Promise.all([
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_EVAL_SUITES: 'true' },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } }),
    startApi(),
  ]);
  const e = await member(prod, 'editor');
  editor = e.headers;
  editorId = e.userId;
  viewer = (await member(prod, 'viewer')).headers;
});
afterAll(async () => {
  await Promise.all([prod.close(), noFlag.close(), graded.close()]);
});

const SCHEMA = {
  type: 'object',
  required: ['category', 'urgent'],
  properties: {
    category: { type: 'string', enum: ['billing', 'bug', 'other'] },
    urgent: { type: 'boolean' },
  },
};
const body = (over: Record<string, unknown> = {}) => ({
  expectedVersion: 0,
  prompt: 'Classify this ticket: {{trigger.body.subject}}',
  output_schema: SCHEMA,
  model: null,
  cases: [
    { id: 'refund', input: { subject: 'Refund please' }, expected: { category: 'billing' } },
    {
      id: 'crash',
      input: { subject: 'App crashes on start' },
      expected: { category: 'bug', urgent: true },
    },
  ],
  ...over,
});
const save = (name: string, payload: object, headers = editor, h = prod) =>
  h.app.inject({ method: 'POST', url: `/ai/eval-suites/${name}`, headers, payload });
const get = (url: string, headers = viewer, h = prod) =>
  h.app.inject({ method: 'GET', url, headers });

describe('eval suites (REQ-283)', () => {
  it('REQ-283: an editor saves versions and a viewer reads the newest, the list and each version', async () => {
    const first = await save('triage', body());
    expect(first.statusCode, first.body).toBe(201);
    const v1 = EvalSuite.parse(first.json());
    expect(v1).toMatchObject({
      name: 'triage',
      version: 1,
      model: null,
      case_count: 2,
      created_by: editorId,
      output_schema: SCHEMA,
    });
    expect(v1.cases.map((c) => c.id)).toEqual(['refund', 'crash']);

    const second = await save('triage', body({ expectedVersion: 1, model: 'gpt-6-luna' }));
    expect(second.statusCode, second.body).toBe(201);
    expect(EvalSuite.parse(second.json())).toMatchObject({ version: 2, model: 'gpt-6-luna' });

    const latest = await get('/ai/eval-suites/triage');
    expect(latest.statusCode, latest.body).toBe(200);
    expect(EvalSuite.parse(latest.json())).toMatchObject({ version: 2, prompt: body().prompt });

    const old = await get('/ai/eval-suites/triage/versions/1');
    expect(EvalSuite.parse(old.json())).toMatchObject({ version: 1, model: null });

    const versions = EvalSuiteVersions.parse((await get('/ai/eval-suites/triage/versions')).json());
    expect(versions.versions.map((v) => v.version)).toEqual([2, 1]);

    await save('alpha', body());
    const list = EvalSuiteList.parse((await get('/ai/eval-suites')).json());
    expect(list.suites.map((s) => [s.name, s.version, s.case_count])).toEqual([
      ['alpha', 1, 2],
      ['triage', 2, 2],
    ]);
  });

  it('REQ-283: a save equal to the newest version answers it with 200 and stores nothing', async () => {
    const first = await save('same', body());
    expect(first.statusCode).toBe(201);
    // Keys in another order are the same suite; jsonb keeps its own order anyway.
    const reordered = body({
      output_schema: { properties: SCHEMA.properties, required: SCHEMA.required, type: 'object' },
    });
    const again = await save('same', reordered);
    expect(again.statusCode, again.body).toBe(200);
    expect(EvalSuite.parse(again.json()).version).toBe(1);
    const versions = EvalSuiteVersions.parse((await get('/ai/eval-suites/same/versions')).json());
    expect(versions.versions).toHaveLength(1);
  });

  it('REQ-283: a save based on an older version is 409 eval_suite_version_conflict naming the latest', async () => {
    await save('race', body());
    expect((await save('race', body({ expectedVersion: 1, model: 'a' }))).statusCode).toBe(201);
    const stale = await save('race', body({ expectedVersion: 1, model: 'b' }));
    expect(stale.statusCode, stale.body).toBe(409);
    const err = ErrorBody.parse(stale.json());
    expect(err.error.code).toBe('eval_suite_version_conflict');
    expect(err.error.details).toEqual([
      { code: 'latest_version', path: 'expectedVersion', message: '2' },
    ]);
    const fresh = await save('fresh', body({ expectedVersion: 3 }));
    expect(ErrorBody.parse(fresh.json()).error.code).toBe('eval_suite_version_conflict');
    expect((await get('/ai/eval-suites/fresh')).statusCode).toBe(404);
  });

  it('REQ-283: a case expecting an undeclared field or a value outside the enum is 422 invalid_eval_case', async () => {
    const res = await save(
      'bad-cases',
      body({
        cases: [
          { id: 'a', input: {}, expected: { category: 'refund' } },
          { id: 'b', input: {}, expected: { priority: 'high' } },
          { id: 'c', input: {}, expected: { urgent: false } },
        ],
      }),
    );
    expect(res.statusCode, res.body).toBe(422);
    const err = ErrorBody.parse(res.json());
    expect(err.error.code).toBe('invalid_eval_case');
    expect(err.error.details?.map((d) => d.path)).toEqual([
      'cases.0.expected.category',
      'cases.1.expected.priority',
    ]);
    expect((await get('/ai/eval-suites/bad-cases')).statusCode).toBe(404);
  });

  it('REQ-283: an output_schema that does not compile is 422 invalid_output_schema', async () => {
    const res = await save(
      'bad-schema',
      body({ output_schema: { type: 'object', properties: { category: { type: 'nope' } } } }),
    );
    expect(res.statusCode, res.body).toBe(422);
    expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_output_schema');
    const big = await save(
      'big-schema',
      body({ output_schema: { ...SCHEMA, description: 'x'.repeat(16 * 1024) } }),
    );
    expect(big.statusCode, big.body).toBe(422);
    expect(ErrorBody.parse(big.json()).error.code).toBe('invalid_output_schema');
    expect((await get('/ai/eval-suites/big-schema')).statusCode).toBe(404);
  });

  it('REQ-283: malformed bodies and names are 400 and store nothing', async () => {
    const cases = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `c${String(i)}`,
        input: {},
        expected: { category: 'bug' },
      }));
    const dup = cases(2).map((c) => ({ ...c, id: 'same' }));
    for (const bad of [
      body({ cases: [] }),
      body({ cases: cases(201) }),
      body({ cases: dup }),
      body({ prompt: '' }),
      body({ prompt: 'x'.repeat(32 * 1024 + 1) }),
      body({ model: '' }),
      body({
        cases: [{ id: 'a', input: { big: 'x'.repeat(8 * 1024) }, expected: { urgent: true } }],
      }),
      body({ cases: [{ id: 'a', input: {}, expected: {} }] }),
      body({ cases: [{ id: 'a', input: {}, expected: { category: ['bug'] } }] }),
      body({ expectedVersion: -1 }),
      body({
        cases: [
          {
            id: 'a',
            input: {},
            expected: Object.fromEntries(
              Array.from({ length: 21 }, (_, i) => [`f${String(i)}`, 1]),
            ),
          },
        ],
      }),
      body({ prompt: 'Lone \ud800 surrogate' }),
      body({ cases: [{ id: 'a', input: { ['k\udc00']: 1 }, expected: { urgent: true } }] }),
      body({ cases: [{ id: 'a', input: { s: 'nul\u0000' }, expected: { urgent: true } }] }),
      { ...body(), extra: true },
    ]) {
      const res = await save('malformed', bad);
      expect(res.statusCode, res.body).toBe(400);
    }
    expect((await save('Not_Lower', body())).statusCode).toBe(400);
    expect((await get('/ai/eval-suites/triage/versions/0')).statusCode).toBe(400);
    const huge = await save('huge', body({ prompt: 'x'.repeat(1024 * 1024) }));
    expect(huge.statusCode).toBe(413);
    expect((await save('-dash', body())).statusCode).toBe(400);
    expect((await get('/ai/eval-suites/malformed')).statusCode).toBe(404);
  });

  it('REQ-283: an unknown suite or version is 404', async () => {
    expect((await get('/ai/eval-suites/nobody')).statusCode).toBe(404);
    expect((await get('/ai/eval-suites/nobody/versions')).statusCode).toBe(404);
    expect((await get('/ai/eval-suites/triage/versions/99')).statusCode).toBe(404);
  });

  it('REQ-283: viewers read suites but only editors and up save them', async () => {
    const res = await save('viewer-try', body(), viewer);
    expect(res.statusCode, res.body).toBe(403);
    expect((await get('/ai/eval-suites', viewer)).statusCode).toBe(200);
  });

  it('REQ-283: an API key reads suites with workflows:read and saves them with workflows:write', async () => {
    async function key(id: string, scopes: ('workflows:read' | 'workflows:write')[]) {
      const k = mintApiKey('test');
      await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
        id,
        name: id,
        prefix: k.prefix,
        secretSha256: k.secretSha256,
        scopes,
        createdByUserId: null,
        expiresAt: null,
      });
      return { authorization: `Bearer ${k.key}` };
    }
    const reader = await key('key_evals_read', ['workflows:read']);
    const writer = await key('key_evals_write', ['workflows:read', 'workflows:write']);
    expect((await get('/ai/eval-suites', reader)).statusCode).toBe(200);
    expect((await save('from-ci', body(), reader)).statusCode).toBe(403);
    const saved = await save('from-ci', body(), writer);
    expect(saved.statusCode, saved.body).toBe(201);
    expect(EvalSuite.parse(saved.json()).created_by).toBe('key_evals_write');
  });

  it('REQ-283: every new version is an audit event with its name, version, model and case count, never its prompt or cases', async () => {
    await save('audited', body());
    await save('audited', body());
    const { rows } = await prod.tdb.pool.query<{
      action: string;
      target_id: string;
      actor_id: string;
      summary: unknown;
    }>(
      `SELECT action, target_id, actor_id, summary FROM audit_events
       WHERE action = 'eval_suite_saved' AND target_id = 'audited' ORDER BY id`,
    );
    expect(rows).toEqual([
      {
        action: 'eval_suite_saved',
        target_id: 'audited',
        actor_id: editorId,
        summary: { name: 'audited', version: 1, model: null, case_count: 2 },
      },
    ]);
  });

  it('REQ-283: two saves of the same new suite at once store one version; the other is 409', async () => {
    const both = await Promise.all([
      save('together', body({ model: 'a' })),
      save('together', body({ model: 'b' })),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const versions = EvalSuiteVersions.parse(
      (await get('/ai/eval-suites/together/versions')).json(),
    );
    expect(versions.versions).toHaveLength(1);
  });

  it('REQ-283: the table refuses what the api refuses, so no other path can store it', async () => {
    const insert = (
      version: number,
      name = 'direct',
      cases = '[{"id":"a","input":{},"expected":{"x":1}}]',
    ) =>
      prod.tdb.pool.query(
        `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
         VALUES ('ws_default', $1, $2, 'p', '{}', $3::jsonb)`,
        [name, version, cases],
      );
    await expect(insert(0)).rejects.toThrow(/check constraint/);
    await expect(insert(1001)).rejects.toThrow(/check constraint/);
    await expect(insert(1, 'Bad Name')).rejects.toThrow(/check constraint/);
    await expect(insert(1, 'direct', '[]')).rejects.toThrow(/check constraint/);
    // The generated case_count refuses a non-array before the check runs.
    await expect(insert(1, 'direct', '{}')).rejects.toThrow(/non-array/);
  });

  it('REQ-283: a suite keeps at most 1000 versions; the next save is 409 eval_suite_version_limit_reached', async () => {
    // 'race' is at version 2 from the conflict test; it keeps its slot under the suite limit.
    await prod.tdb.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
       SELECT 'ws_default', 'race', g, 'p' || g, '{"type":"object"}', '[{"id":"a","input":{},"expected":{"x":1}}]'
       FROM generate_series(3, 1000) g`,
    );
    const res = await save('race', body({ expectedVersion: 1000 }));
    expect(res.statusCode, res.body).toBe(409);
    expect(ErrorBody.parse(res.json()).error.code).toBe('eval_suite_version_limit_reached');
  });

  it('REQ-283: a workspace keeps at most 100 suites; a 101st name is 409 eval_suite_limit_reached', async () => {
    const { rows } = await prod.tdb.pool.query<{ n: string }>(
      `SELECT count(DISTINCT name)::text AS n FROM eval_suites WHERE workspace_id = 'ws_default'`,
    );
    const have = Number(rows[0]?.n ?? '0');
    // Filled in SQL: a hundred saves through the api would only test the same path again.
    await prod.tdb.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
       SELECT 'ws_default', 'fill-' || g, 1, 'p', '{"type":"object"}', '[{"id":"a","input":{},"expected":{"x":1}}]'
       FROM generate_series(1, $1::int) g`,
      [100 - have],
    );
    // One slot left: two new names at once take it once.
    await prod.tdb.pool.query(`DELETE FROM eval_suites WHERE name = 'fill-1'`);
    const both = await Promise.all([save('last-a', body()), save('last-b', body())]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const res = await save('one-too-many', body());
    expect(res.statusCode, res.body).toBe(409);
    expect(ErrorBody.parse(res.json()).error.code).toBe('eval_suite_limit_reached');
    // A new version of a suite the workspace already keeps still saves.
    expect((await save('triage', body({ expectedVersion: 2 }))).statusCode).toBe(201);
  });

  it('REQ-283: with the flag off, and under graded, the routes do not exist', async () => {
    for (const h of [noFlag, graded]) {
      expect((await get('/ai/eval-suites', {}, h)).statusCode).toBe(404);
      expect((await save('triage', body(), {}, h)).statusCode).toBe(404);
    }
  });
});
