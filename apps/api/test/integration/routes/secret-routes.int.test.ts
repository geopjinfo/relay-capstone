import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createLocalKeyWrapper,
  createLocalSecretCipher,
  dataKeyAad,
  open,
  secretAad,
} from '@relay/clients';
import {
  API_KEY_SCOPES,
  ErrorBody,
  Secret,
  SecretList,
  SecretVersion,
  TriggerResponse,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createUnitOfWork,
  createWorkspaceKeyRepository,
  DEFAULT_SCOPE,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createLogger } from '../../../src/observability/logger.js';
import { rewrapWorkspaceKeys } from '../../../src/services/secret-rewrap-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 3);
const NEW_KEK = Buffer.alloc(32, 4);
const ENV = { RELAY_PROFILE: 'production', RELAY_SECRETS: 'true' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

function put(h: ApiHarness, name: string, value: string) {
  return h.app.inject({
    method: 'PUT',
    url: `/secrets/${name}`,
    headers: JSON_AUTH,
    payload: JSON.stringify({ value }),
  });
}

async function row(h: ApiHarness, name: string, version: number) {
  const res = await h.tdb.pool.query<{
    ciphertext: Buffer;
    kek_id: string;
    wrapped_key: Buffer;
    workspace_id: string;
  }>(
    `SELECT s.ciphertext, k.kek_id, k.wrapped_key, s.workspace_id
       FROM secrets s JOIN workspace_keys k USING (workspace_id)
      WHERE s.name = $1 AND s.version = $2`,
    [name, version],
  );
  const r = res.rows[0];
  if (r === undefined) throw new Error(`no row for ${name} v${String(version)}`);
  return r;
}

/** Audit rows after `after` (REQ-215), oldest first. */
async function auditAfter(h: ApiHarness, after: string) {
  const res = await h.tdb.pool.query<{
    actor_type: string;
    actor_id: string | null;
    channel: string;
    area: string;
    action: string;
    target_type: string | null;
    target_id: string | null;
    summary: Record<string, unknown>;
    workspace_id: string;
  }>(
    `SELECT actor_type, actor_id, channel, area, action, target_type, target_id, summary, workspace_id
       FROM audit_events WHERE id > $1::bigint ORDER BY id`,
    [after],
  );
  return res.rows;
}

async function lastAuditId(h: ApiHarness): Promise<string> {
  const res = await h.tdb.pool.query<{ id: string }>(
    'SELECT coalesce(max(id), 0)::text AS id FROM audit_events',
  );
  return res.rows[0]?.id ?? '0';
}

describe('/secrets (production profile, RELAY_SECRETS on)', () => {
  let h: ApiHarness;
  const logLines: string[] = [];
  beforeAll(async () => {
    h = await startApi({
      env: { ...ENV, RELAY_SECRETS_KEK: KEK.toString('base64') },
      // The production logger, redaction included, so the audit line is checked as shipped.
      logger: createLogger({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-223: a put stores a sealed version that opens only with the workspace key, and no answer or log carries the value', async () => {
    const value = 'sk_live_do-not-print-me';
    const res = await put(h, 'STRIPE_KEY', value);
    expect(res.statusCode, res.body).toBe(201);
    expect(SecretVersion.parse(JSON.parse(res.body))).toMatchObject({
      name: 'STRIPE_KEY',
      version: 1,
      status: 'active',
      revoked_at: null,
    });
    const stored = await row(h, 'STRIPE_KEY', 1);
    expect(stored.ciphertext.includes(Buffer.from(value))).toBe(false);
    const keys = createLocalKeyWrapper(KEK);
    expect(stored.kek_id).toBe(keys.currentKekId);
    const dek = await keys.unwrap(
      stored.wrapped_key,
      stored.kek_id,
      dataKeyAad(stored.workspace_id),
    );
    const aad = secretAad(stored.workspace_id, 'STRIPE_KEY', 1);
    expect(open(dek, stored.ciphertext, aad).toString()).toBe(value);

    const list = await h.app.inject({ method: 'GET', url: '/secrets', headers: AUTH });
    const one = await h.app.inject({ method: 'GET', url: '/secrets/STRIPE_KEY', headers: AUTH });
    for (const r of [res, list, one]) expect(r.body).not.toContain(value);
    expect(logLines.some((l) => l.includes('"secret_name":"STRIPE_KEY"'))).toBe(true);
    expect(logLines.join('\n')).not.toContain(value);
  });

  it('REQ-223: each put is a new version; list and get show versions, newest first, and the current one', async () => {
    for (const v of ['a1', 'a2', 'a3']) expect((await put(h, 'ROTATING', v)).statusCode).toBe(201);
    const one = Secret.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/secrets/ROTATING', headers: AUTH })).body,
      ),
    );
    expect(one.current_version).toBe(3);
    expect(one.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    const list = SecretList.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/secrets', headers: AUTH })).body),
    );
    expect(list.secrets.find((s) => s.name === 'ROTATING')).toMatchObject({
      current_version: 3,
      versions: 3,
    });
    // One data key per workspace, shared by every secret in it.
    const keys = await h.tdb.pool.query('SELECT 1 FROM workspace_keys');
    expect(keys.rowCount).toBe(1);
  });

  it('REQ-223: concurrent puts to one name get distinct versions', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => put(h, 'RACED', `v${String(i)}`)),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
    const versions = results.map((r) => SecretVersion.parse(JSON.parse(r.body)).version);
    expect([...versions].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('REQ-223: revoking a version keeps it listed, moves current_version down, and twice is fine', async () => {
    await put(h, 'REVOKE_ME', 'one');
    await put(h, 'REVOKE_ME', 'two');
    const revoke = () =>
      h.app.inject({
        method: 'POST',
        url: '/secrets/REVOKE_ME/versions/2/revoke',
        headers: JSON_AUTH,
      });
    const first = await revoke();
    expect(first.statusCode, first.body).toBe(200);
    expect(SecretVersion.parse(JSON.parse(first.body))).toMatchObject({
      version: 2,
      status: 'revoked',
    });
    expect((await revoke()).statusCode).toBe(200);
    const one = Secret.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/secrets/REVOKE_ME', headers: AUTH })).body,
      ),
    );
    expect(one.current_version).toBe(1);
    await h.app.inject({
      method: 'POST',
      url: '/secrets/REVOKE_ME/versions/1/revoke',
      headers: JSON_AUTH,
    });
    const none = Secret.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/secrets/REVOKE_ME', headers: AUTH })).body,
      ),
    );
    expect(none.current_version).toBeNull();
  });

  it('REQ-215: a put and a revoke each write one audit row naming the secret and version, never the value', async () => {
    const value = 'sk_live_audit-must-not-hold-this';
    const start = await lastAuditId(h);
    expect((await put(h, 'AUDITED', value)).statusCode).toBe(201);
    expect((await put(h, 'AUDITED', 'second')).statusCode).toBe(201);
    const revoke = (version: number) =>
      h.app.inject({
        method: 'POST',
        url: `/secrets/AUDITED/versions/${String(version)}/revoke`,
        headers: JSON_AUTH,
      });
    expect((await revoke(2)).statusCode).toBe(200);
    // A repeat revoke changes nothing and an unknown version is refused: neither writes a row.
    expect((await revoke(2)).statusCode).toBe(200);
    expect((await revoke(9)).statusCode).toBe(404);
    // Reads are not audited.
    await h.app.inject({ method: 'GET', url: '/secrets/AUDITED', headers: AUTH });

    const rows = await auditAfter(h, start);
    expect(
      rows.map((r) => [r.actor_type, r.channel, r.area, r.action, r.target_type, r.target_id]),
    ).toEqual([
      ['demo_token', 'api', 'secrets', 'version_added', 'secret', 'AUDITED'],
      ['demo_token', 'api', 'secrets', 'version_added', 'secret', 'AUDITED'],
      ['demo_token', 'api', 'secrets', 'version_revoked', 'secret', 'AUDITED'],
    ]);
    expect(rows.map((r) => r.summary)).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 2, before: { status: 'active' }, after: { status: 'revoked' } },
    ]);
    expect(JSON.stringify(rows)).not.toContain(value);
  });

  it.each([
    ['an unknown name', 'GET', '/secrets/NOPE', 404, 'not_found'],
    ['an unknown version', 'POST', '/secrets/STRIPE_KEY/versions/99/revoke', 404, 'not_found'],
    ['a name starting with a digit', 'GET', '/secrets/1BAD', 400, 'invalid_request'],
    ['a name with a dash', 'GET', '/secrets/BAD-NAME', 400, 'invalid_request'],
    ['version 0', 'POST', '/secrets/STRIPE_KEY/versions/0/revoke', 400, 'invalid_request'],
  ])('REQ-223: %s is %i %s', async (_label, method, url, status, code) => {
    const res = await h.app.inject({
      method: method === 'GET' ? 'GET' : 'POST',
      url,
      headers: JSON_AUTH,
    });
    expect(res.statusCode, res.body).toBe(status);
    expect(errorOf(res.body).code).toBe(code);
  });

  it.each([
    ['an empty value', { value: '' }],
    ['a value over 16384 characters', { value: 'x'.repeat(16_385) }],
    ['an unknown key', { value: 'v', note: 'x' }],
  ])('REQ-223: %s is a 400', async (_label, body) => {
    const res = await h.app.inject({
      method: 'PUT',
      url: '/secrets/BODY_CHECK',
      headers: JSON_AUTH,
      payload: JSON.stringify(body),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('/secrets first write', () => {
  it('REQ-223: concurrent first puts in a fresh workspace agree on one data key, and every version opens', async () => {
    const h = await startApi({ env: { ...ENV, RELAY_SECRETS_KEK: KEK.toString('base64') } });
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => put(h, `FIRST_${String(i % 2)}`, `v${String(i)}`)),
      );
      expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
      expect((await h.tdb.pool.query('SELECT 1 FROM workspace_keys')).rowCount).toBe(1);
      const keys = createLocalKeyWrapper(KEK);
      for (const r of results) {
        const { name, version } = SecretVersion.parse(JSON.parse(r.body));
        const stored = await row(h, name, version);
        const dek = await keys.unwrap(
          stored.wrapped_key,
          stored.kek_id,
          dataKeyAad(stored.workspace_id),
        );
        expect(() =>
          open(dek, stored.ciphertext, secretAad(stored.workspace_id, name, version)),
        ).not.toThrow();
      }
    } finally {
      await h.close();
    }
  });

  it('REQ-223: an API key gets 403 on the secrets routes whatever its scopes', async () => {
    const h = await startApi({ env: { ...ENV, RELAY_SECRETS_KEK: KEK.toString('base64') } });
    try {
      const minted = mintApiKey('test');
      await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
        id: 'key_sec00001',
        name: 'all scopes',
        prefix: minted.prefix,
        secretSha256: minted.secretSha256,
        scopes: [...API_KEY_SCOPES],
        createdByUserId: null,
        expiresAt: null,
      });
      const headers = { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' };
      for (const [method, url] of [
        ['GET', '/secrets'],
        ['PUT', '/secrets/KEYED'],
        ['POST', '/secrets/KEYED/versions/1/revoke'],
      ] as const) {
        const res = await h.app.inject({
          method,
          url,
          headers,
          ...(method === 'PUT' ? { payload: JSON.stringify({ value: 'v' }) } : {}),
        });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
      }
    } finally {
      await h.close();
    }
  });
});

describe('/secrets KEK handling', () => {
  it('REQ-223: after a rotation the old key still opens, and the next put rewraps the workspace key under the new KEK', async () => {
    const before = await startApi({ env: { ...ENV, RELAY_SECRETS_KEK: KEK.toString('base64') } });
    try {
      const start = await lastAuditId(before);
      expect((await put(before, 'API_TOKEN', 'first')).statusCode).toBe(201);
      // The same database under a rotated api: new KEK current, the old one kept as previous.
      const after = await startApi({
        env: {
          ...ENV,
          RELAY_SECRETS_KEK: NEW_KEK.toString('base64'),
          RELAY_SECRETS_KEK_PREVIOUS: KEK.toString('hex'),
        },
        database: before.tdb,
      });
      try {
        expect((await put(after, 'API_TOKEN', 'second')).statusCode).toBe(201);
        const stored = await row(before, 'API_TOKEN', 1);
        const rotated = createLocalKeyWrapper(NEW_KEK);
        // REQ-215: the put that made the workspace key, and the one that moved it, say so.
        expect((await auditAfter(before, start)).map((r) => r.summary)).toEqual([
          {
            version: 1,
            workspace_key: {
              change: 'created',
              after: { kek_id: createLocalKeyWrapper(KEK).currentKekId },
            },
          },
          {
            version: 2,
            workspace_key: {
              change: 'rewrapped',
              before: { kek_id: createLocalKeyWrapper(KEK).currentKekId },
              after: { kek_id: rotated.currentKekId },
            },
          },
        ]);
        expect(stored.kek_id).toBe(rotated.currentKekId);
        const dek = await rotated.unwrap(
          stored.wrapped_key,
          stored.kek_id,
          dataKeyAad(stored.workspace_id),
        );
        // The data key is the same one, so version 1 still opens under it.
        const aad = secretAad(stored.workspace_id, 'API_TOKEN', 1);
        expect(open(dek, stored.ciphertext, aad).toString()).toBe('first');
      } finally {
        await after.close();
      }

      // Without the old KEK the workspace key can't be unwrapped: 503, nothing stored.
      const lost = await startApi({
        env: { ...ENV, RELAY_SECRETS_KEK: Buffer.alloc(32, 5).toString('base64') },
        database: before.tdb,
      });
      try {
        const res = await put(lost, 'API_TOKEN', 'third');
        expect(res.statusCode).toBe(503);
        expect(errorOf(res.body).code).toBe('secrets_unavailable');
      } finally {
        await lost.close();
      }
    } finally {
      await before.close();
    }
  });

  it('REQ-223: with RELAY_SECRETS off the routes are not there', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      const res = await h.app.inject({ method: 'GET', url: '/secrets', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});

describe('secrets rewrap tool', () => {
  it('REQ-223: after a rotation the rewrap moves every workspace key to the new KEK and runs again as a no-op', async () => {
    const h = await startApi({ env: { ...ENV, RELAY_SECRETS_KEK: KEK.toString('base64') } });
    try {
      expect((await put(h, 'TOOL_TOKEN', 'kept')).statusCode).toBe(201);
      const uow = createUnitOfWork(h.db, (ex) => ({
        workspaceKeys: createWorkspaceKeyRepository(ex),
        auditIn: (workspaceId: string) => createAuditRepository(ex, { workspaceId }),
      }));
      const KEK_ID = createLocalSecretCipher(KEK).currentKekId;
      const rotated = createLocalSecretCipher(NEW_KEK, [KEK]);
      const before = await lastAuditId(h);
      expect(await rewrapWorkspaceKeys({ uow, cipher: rotated, batch: 1 })).toEqual({
        rewrapped: 1,
        failed: [],
        remaining: 0,
      });
      // REQ-215: each key moved is one row, in its own workspace, by the operator's tool.
      const moved = await auditAfter(h, before);
      expect(moved).toEqual([
        {
          actor_type: 'system',
          actor_id: null,
          channel: 'cli',
          area: 'secrets',
          action: 'key_rewrapped',
          target_type: 'workspace',
          target_id: 'ws_default',
          workspace_id: 'ws_default',
          summary: {
            before: { kek_id: KEK_ID },
            after: { kek_id: rotated.currentKekId },
          },
        },
      ]);
      const afterFirst = await lastAuditId(h);
      expect(await rewrapWorkspaceKeys({ uow, cipher: rotated })).toEqual({
        rewrapped: 0,
        failed: [],
        remaining: 0,
      });
      const stored = await row(h, 'TOOL_TOKEN', 1);
      const onlyNew = createLocalKeyWrapper(NEW_KEK);
      const dek = await onlyNew.unwrap(
        stored.wrapped_key,
        stored.kek_id,
        dataKeyAad(stored.workspace_id),
      );
      expect(
        open(dek, stored.ciphertext, secretAad(stored.workspace_id, 'TOOL_TOKEN', 1)).toString(),
      ).toBe('kept');
      // A key under a KEK nobody configured is reported, left as it is, and doesn't stop the run.
      const unknown = createLocalSecretCipher(Buffer.alloc(32, 6));
      expect(await rewrapWorkspaceKeys({ uow, cipher: unknown })).toEqual({
        rewrapped: 0,
        failed: ['ws_default'],
        remaining: 1,
      });
      // A run that moved nothing, or couldn't open a key, writes no row.
      expect(await auditAfter(h, afterFirst)).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

describe('secret references in workflows', () => {
  const def = (id: string, url: string, headers: Record<string, unknown>) => ({
    id,
    name: 'Calls with a secret',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: { method: 'POST', url, headers, body: { amount: 1 } },
        next: null,
      },
    ],
  });
  const send = (h: ApiHarness, method: 'POST' | 'GET', url: string, body?: unknown) =>
    h.app.inject({
      method,
      url,
      headers: body === undefined ? AUTH : JSON_AUTH,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  it('REQ-223: publish checks references, a GET shows them, and a trigger pins the current version', async () => {
    const h = await startApi({ env: { ...ENV, RELAY_SECRETS_KEK: KEK.toString('base64') } });
    try {
      const good = def('wf_ref_ok', 'https://api.example.test/charge', {
        Authorization: { $secret: 'CHARGE_TOKEN' },
      });
      expect((await send(h, 'POST', '/workflows', good)).statusCode).toBe(201);
      expect((await send(h, 'POST', '/workflows/wf_ref_ok/publish')).statusCode).toBe(200);
      // A credential header reads [Redacted] whatever it holds, reference or not.
      const read = await send(h, 'GET', '/workflows/wf_ref_ok');
      expect(read.body).not.toContain('CHARGE_TOKEN');

      // Nothing stored under the name yet: the run could only fail, so the trigger refuses.
      const missing = await send(h, 'POST', '/workflows/wf_ref_ok/trigger', { input: {} });
      expect(missing.statusCode, missing.body).toBe(422);
      expect(errorOf(missing.body)).toMatchObject({ code: 'secret_missing' });
      expect(errorOf(missing.body).message).toContain('CHARGE_TOKEN');

      await put(h, 'CHARGE_TOKEN', 'Bearer one');
      await put(h, 'CHARGE_TOKEN', 'Bearer two');
      await h.app.inject({
        method: 'POST',
        url: '/secrets/CHARGE_TOKEN/versions/2/revoke',
        headers: JSON_AUTH,
      });
      const run = await send(h, 'POST', '/workflows/wf_ref_ok/trigger', { input: {} });
      expect(run.statusCode, run.body).toBe(202);
      const runId = TriggerResponse.parse(JSON.parse(run.body)).run_id;
      const pins = await h.tdb.pool.query<{ secret_pins: unknown }>(
        'SELECT secret_pins FROM runs WHERE id = $1',
        [runId],
      );
      // The newest active version: 2 is revoked, so 1.
      expect(pins.rows[0]?.secret_pins).toEqual({ CHARGE_TOKEN: 1 });

      // A templated host could send the secret anywhere: refused.
      const anywhere = def('wf_ref_host', '{{trigger.body.callback}}', {
        Authorization: { $secret: 'CHARGE_TOKEN' },
      });
      expect((await send(h, 'POST', '/workflows', anywhere)).statusCode).toBe(201);
      const host = await send(h, 'POST', '/workflows/wf_ref_host/publish');
      expect(host.statusCode).toBe(422);
      expect(errorOf(host.body)).toMatchObject({
        code: 'invalid_secret_ref',
        details: [{ path: 'nodes.0.params.url' }],
      });

      // A malformed reference is refused at publish, naming where it is.
      const bad = def('wf_ref_bad', 'https://api.example.test/', {
        Authorization: { $secret: 'bad-name' },
      });
      expect((await send(h, 'POST', '/workflows', bad)).statusCode).toBe(201);
      const refused = await send(h, 'POST', '/workflows/wf_ref_bad/publish');
      expect(refused.statusCode).toBe(422);
      expect(errorOf(refused.body)).toMatchObject({
        code: 'invalid_secret_ref',
        details: [{ path: 'nodes.0.params.headers.Authorization' }],
      });
    } finally {
      await h.close();
    }
  });

  it('REQ-223: with the store off, a $secret object is v1 data: it publishes and pins nothing', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      const v1 = def('wf_ref_v1', 'https://api.example.test/', {
        Authorization: { $secret: 'bad-name' },
      });
      expect((await send(h, 'POST', '/workflows', v1)).statusCode).toBe(201);
      expect((await send(h, 'POST', '/workflows/wf_ref_v1/publish')).statusCode).toBe(200);
      const run = await send(h, 'POST', '/workflows/wf_ref_v1/trigger', { input: {} });
      expect(run.statusCode).toBe(202);
      const pins = await h.tdb.pool.query<{ secret_pins: unknown }>(
        'SELECT secret_pins FROM runs WHERE id = $1',
        [TriggerResponse.parse(JSON.parse(run.body)).run_id],
      );
      expect(pins.rows[0]?.secret_pins).toEqual({});
    } finally {
      await h.close();
    }
  });
});
