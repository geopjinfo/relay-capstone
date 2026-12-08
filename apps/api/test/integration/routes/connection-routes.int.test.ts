import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createLocalKeyWrapper,
  createSsrfGuardedAgent,
  dataKeyAad,
  open,
  secretAad,
} from '@relay/clients';
import {
  API_KEY_SCOPES,
  Connection,
  ConnectionCheck,
  ConnectionList,
  ConnectionUsage,
  ErrorBody,
  TriggerResponse,
} from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createLogger } from '../../../src/observability/logger.js';
import { createConnectionProbe, createConnectionTokenProbe } from '../../../src/wiring.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 7);
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_SECRETS: 'true',
  RELAY_CONNECTIONS: 'true',
  RELAY_SECRETS_KEK: KEK.toString('base64'),
};
const TOKEN = 'tok_live_never-print-this-one';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

function put(h: ApiHarness, name: string, body: unknown) {
  return h.app.inject({
    method: 'PUT',
    url: `/connections/${name}`,
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
}

const bearer = (over: Record<string, unknown> = {}) => ({
  type: 'bearer',
  config: {},
  secrets: { token: TOKEN },
  allowed_origins: ['https://API.Example.com'],
  ...over,
});

async function get(h: ApiHarness, name: string) {
  const res = await h.app.inject({ method: 'GET', url: `/connections/${name}`, headers: AUTH });
  return { res, body: res.statusCode === 200 ? Connection.parse(JSON.parse(res.body)) : null };
}

async function sealed(h: ApiHarness, name: string, version: number) {
  const res = await h.tdb.pool.query<{
    ciphertext: Buffer | null;
    kek_id: string;
    wrapped_key: Buffer;
    workspace_id: string;
  }>(
    `SELECT v.ciphertext, k.kek_id, k.wrapped_key, v.workspace_id
       FROM connection_versions v JOIN workspace_keys k USING (workspace_id)
      WHERE v.name = $1 AND v.version = $2`,
    [name, version],
  );
  const r = res.rows[0];
  if (r === undefined) throw new Error(`no version ${String(version)} of ${name}`);
  return r;
}

async function lastAuditId(h: ApiHarness): Promise<string> {
  const res = await h.tdb.pool.query<{ id: string }>(
    'SELECT coalesce(max(id), 0)::text AS id FROM audit_events',
  );
  return res.rows[0]?.id ?? '0';
}

async function auditAfter(h: ApiHarness, after: string) {
  const res = await h.tdb.pool.query<{
    area: string;
    action: string;
    target_type: string | null;
    target_id: string | null;
    summary: Record<string, unknown>;
  }>(
    `SELECT area, action, target_type, target_id, summary
       FROM audit_events WHERE id > $1::bigint ORDER BY id`,
    [after],
  );
  return res.rows;
}

describe('/connections (production profile, RELAY_CONNECTIONS on)', () => {
  let h: ApiHarness;
  const logLines: string[] = [];
  beforeAll(async () => {
    h = await startApi({
      env: ENV,
      logger: createLogger({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-460: a put stores version 1 with normalised origins and sealed credentials that open only as this connection, and no answer or log carries them', async () => {
    const res = await put(h, 'CRM', bearer());
    expect(res.statusCode, res.body).toBe(201);
    const made = Connection.parse(JSON.parse(res.body));
    expect(made).toMatchObject({
      name: 'CRM',
      type: 'bearer',
      status: 'unchecked',
      current_version: 1,
      allowed_origins: ['https://api.example.com:443'],
      last_checked_at: null,
      last_error: null,
    });
    expect(made.versions).toEqual([
      expect.objectContaining({ version: 1, type: 'bearer', config: {}, secrets_from_version: 1 }),
    ]);

    const stored = await sealed(h, 'CRM', 1);
    const ciphertext = stored.ciphertext;
    if (ciphertext === null) throw new Error('version 1 holds no credentials');
    expect(ciphertext.includes(Buffer.from(TOKEN))).toBe(false);
    const keys = createLocalKeyWrapper(KEK);
    const dek = await keys.unwrap(
      stored.wrapped_key,
      stored.kek_id,
      dataKeyAad(stored.workspace_id),
    );
    const opened = open(dek, ciphertext, secretAad(stored.workspace_id, 'connection:CRM', 1));
    expect(JSON.parse(opened.toString())).toEqual({ token: TOKEN });
    // Sealed for this connection and version: the bytes don't open as a secret of the same name,
    // as another connection, or as another version.
    for (const [name, version] of [
      ['CRM', 1],
      ['connection:OTHER', 1],
      ['connection:CRM', 2],
    ] as const)
      expect(() => open(dek, ciphertext, secretAad(stored.workspace_id, name, version))).toThrow();

    const list = await h.app.inject({ method: 'GET', url: '/connections', headers: AUTH });
    const one = await get(h, 'CRM');
    for (const r of [res, list, one.res]) expect(r.body).not.toContain(TOKEN);
    expect(logLines.some((l) => l.includes('"connection_name":"CRM"'))).toBe(true);
    expect(logLines.join('\n')).not.toContain(TOKEN);
  });

  it('REQ-460: a put without secrets keeps the current credentials, and a type change or a new name needs them', async () => {
    expect((await put(h, 'KEEP', bearer())).statusCode).toBe(201);
    const moved = await put(h, 'KEEP', {
      type: 'bearer',
      config: {},
      allowed_origins: ['https://api.example.com', 'http://intranet.example:8080/'],
    });
    expect(moved.statusCode, moved.body).toBe(201);
    const v2 = Connection.parse(JSON.parse(moved.body));
    expect(v2.current_version).toBe(2);
    expect(v2.allowed_origins).toEqual([
      'https://api.example.com:443',
      'http://intranet.example:8080',
    ]);
    expect(v2.versions.map((v) => [v.version, v.secrets_from_version])).toEqual([
      [2, 1],
      [1, 1],
    ]);
    expect((await sealed(h, 'KEEP', 2)).ciphertext).toBeNull();
    // A third settings-only version still points at the credentials version 1 sealed.
    const v3 = await put(h, 'KEEP', {
      type: 'bearer',
      config: {},
      allowed_origins: ['https://a.example'],
    });
    expect(Connection.parse(JSON.parse(v3.body)).versions[0]?.secrets_from_version).toBe(1);

    const retyped = await put(h, 'KEEP', {
      type: 'basic',
      config: { username: 'svc' },
      allowed_origins: ['https://api.example.com'],
    });
    expect(retyped.statusCode).toBe(422);
    expect(errorOf(retyped.body).code).toBe('connection_secrets_required');
    const fresh = await put(h, 'NEWBIE', {
      type: 'bearer',
      config: {},
      allowed_origins: ['https://x.example'],
    });
    expect(fresh.statusCode).toBe(422);
    expect(errorOf(fresh.body).code).toBe('connection_secrets_required');
    // Refused writes leave nothing behind.
    expect((await get(h, 'KEEP')).body?.current_version).toBe(3);
    expect((await get(h, 'NEWBIE')).res.statusCode).toBe(404);

    const basic = await put(h, 'KEEP', {
      type: 'basic',
      config: { username: 'svc' },
      secrets: { password: 'pw' },
      allowed_origins: ['https://api.example.com'],
    });
    expect(basic.statusCode, basic.body).toBe(201);
    expect(Connection.parse(JSON.parse(basic.body))).toMatchObject({
      type: 'basic',
      current_version: 4,
    });
  });

  it.each([
    ['a path', { allowed_origins: ['https://api.example.com/v1'] }],
    ['user info', { allowed_origins: ['https://u:p@api.example.com'] }],
    ['a query', { allowed_origins: ['https://api.example.com/?a=1'] }],
    ['an empty query', { allowed_origins: ['https://api.example.com?'] }],
    ['a fragment', { allowed_origins: ['https://api.example.com#x'] }],
    ['another scheme', { allowed_origins: ['ftp://api.example.com'] }],
    ['no origins', { allowed_origins: [] }],
    [
      '21 origins',
      { allowed_origins: Array.from({ length: 21 }, (_, i) => `https://h${String(i)}.example`) },
    ],
    ['an unknown type', { type: 'oauth' }],
    ['a stray key', { extra: true }],
    ['a secret field of another type', { secrets: { password: 'x' } }],
    ['an empty token', { secrets: { token: '' } }],
    ['a token with a trailing newline', { secrets: { token: 'tok\r\n' } }],
    ['a wildcard host', { allowed_origins: ['https://*.example.com'] }],
    ['the same origin twice', { allowed_origins: ['https://a.example', 'https://A.example:443'] }],
  ])('REQ-460: a put with %s is a 400 and stores nothing', async (_what, over) => {
    const res = await put(h, 'BAD', bearer(over));
    expect(res.statusCode, res.body).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
    expect((await get(h, 'BAD')).res.statusCode).toBe(404);
  });

  it('REQ-460: typed config: an api_key or hmac header that the transport or idempotency owns is refused, and a valid one is shown on read', async () => {
    for (const header of ['Host', 'idempotency-key', 'Content-Length', 'bad header']) {
      const res = await put(h, 'APIK', {
        type: 'api_key',
        config: { header },
        secrets: { key: 'k' },
        allowed_origins: ['https://api.example.com'],
      });
      expect(res.statusCode, header).toBe(400);
    }
    const hmac = await put(h, 'SIGNER', {
      type: 'hmac',
      config: { header: 'X-Signature', algorithm: 'sha256', encoding: 'hex' },
      secrets: { secret: 'shh' },
      allowed_origins: ['https://hooks.example.com'],
    });
    expect(hmac.statusCode, hmac.body).toBe(201);
    expect(Connection.parse(JSON.parse(hmac.body)).versions[0]?.config).toEqual({
      header: 'X-Signature',
      algorithm: 'sha256',
      encoding: 'hex',
    });
    expect(hmac.body).not.toContain('shh');
  });

  it('REQ-460: concurrent puts to one name get distinct versions', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        put(h, 'RACE', bearer({ secrets: { token: `t${String(i)}` } })),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(6).fill(201));
    const versions = results.map((r) => Connection.parse(JSON.parse(r.body)).current_version);
    expect([...versions].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('REQ-460: disable and enable change the status once each, a new version resets the check, and an unknown name is a 404', async () => {
    expect((await put(h, 'PAUSE', bearer())).statusCode).toBe(201);
    const off = (verb: string, name = 'PAUSE') =>
      h.app.inject({ method: 'POST', url: `/connections/${name}/${verb}`, headers: AUTH });
    const disabled = await off('disable');
    expect(disabled.statusCode).toBe(200);
    expect(Connection.parse(JSON.parse(disabled.body)).status).toBe('disabled');
    // A new version of a disabled connection stays disabled.
    const v2 = await put(h, 'PAUSE', {
      type: 'bearer',
      config: {},
      allowed_origins: ['https://b.example'],
    });
    expect(Connection.parse(JSON.parse(v2.body)).status).toBe('disabled');
    const enabled = await off('enable');
    expect(Connection.parse(JSON.parse(enabled.body)).status).toBe('unchecked');
    expect((await off('disable', 'NOPE')).statusCode).toBe(404);
  });

  it('REQ-460: a new version resets an ok or failing check to unchecked and clears its time and error', async () => {
    expect((await put(h, 'CHECKED', bearer())).statusCode).toBe(201);
    for (const status of ['ok', 'failing']) {
      await h.tdb.pool.query(
        `UPDATE connections SET status = $1, last_checked_at = now(), last_error = 'timed out'
          WHERE name = 'CHECKED'`,
        [status],
      );
      const next = await put(h, 'CHECKED', {
        type: 'bearer',
        config: {},
        allowed_origins: ['https://d.example'],
      });
      expect(Connection.parse(JSON.parse(next.body)), status).toMatchObject({
        status: 'unchecked',
        last_checked_at: null,
        last_error: null,
      });
    }
  });

  it('REQ-460, REQ-215: puts, disables and enables each write one audit row naming the connection, never a credential, and a repeat writes none', async () => {
    const start = await lastAuditId(h);
    expect((await put(h, 'AUDITED', bearer())).statusCode).toBe(201);
    await put(h, 'AUDITED', { type: 'bearer', config: {}, allowed_origins: ['https://c.example'] });
    for (const verb of ['disable', 'disable', 'enable', 'enable'])
      await h.app.inject({ method: 'POST', url: `/connections/AUDITED/${verb}`, headers: AUTH });
    const rows = await auditAfter(h, start);
    expect(rows.map((r) => [r.area, r.action, r.target_type, r.target_id])).toEqual([
      ['secrets', 'connection_version_added', 'connection', 'AUDITED'],
      ['secrets', 'connection_version_added', 'connection', 'AUDITED'],
      ['secrets', 'connection_disabled', 'connection', 'AUDITED'],
      ['secrets', 'connection_enabled', 'connection', 'AUDITED'],
    ]);
    expect(rows[0]?.summary).toMatchObject({
      version: 1,
      type: 'bearer',
      allowed_origins: ['https://api.example.com:443'],
      secrets_changed: true,
    });
    expect(rows[1]?.summary).toMatchObject({ version: 2, secrets_changed: false });
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
  });

  it('REQ-460: the database refuses a version that borrows credentials from another type, and the api role can neither rewrite nor delete a version', async () => {
    expect((await put(h, 'GUARD', bearer())).statusCode).toBe(201);
    await expect(
      h.tdb.pool.query(
        `INSERT INTO connection_versions (workspace_id, name, version, type, config, allowed_origins, secrets_from)
         SELECT workspace_id, name, 2, 'basic', '{"username":"x"}', ARRAY['https://a.example:443'], 1
           FROM connections WHERE name = 'GUARD'`,
      ),
    ).rejects.toThrow(/connection_versions_secrets_from_fkey/);
    // A borrow must point at the version that sealed the credentials, never at another borrow.
    expect(
      (
        await put(h, 'GUARD', {
          type: 'bearer',
          config: {},
          allowed_origins: ['https://e.example'],
        })
      ).statusCode,
    ).toBe(201);
    await expect(
      h.tdb.pool.query(
        `INSERT INTO connection_versions (workspace_id, name, version, type, config, allowed_origins, secrets_from)
         SELECT workspace_id, name, 3, 'bearer', '{}', ARRAY['https://a.example:443'], 2
           FROM connections WHERE name = 'GUARD'`,
      ),
    ).rejects.toThrow(/connection_versions_secrets_from_fkey/);
    // The connection can't point at a version it doesn't have, or claim another type.
    for (const set of ['current_version = 99', "type = 'basic'"])
      await expect(
        h.tdb.pool.query(`UPDATE connections SET ${set} WHERE name = 'GUARD'`),
      ).rejects.toThrow(/connections_current_fkey/);
    const grants = await h.tdb.pool.query<{ privilege_type: string }>(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'relay_api' AND table_name = 'connection_versions' ORDER BY 1`,
    );
    expect(grants.rows.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT']);
  });
});

describe('/connections access', () => {
  it('REQ-460: an API key gets 403 on the connection routes whatever its scopes', async () => {
    const h = await startApi({ env: ENV });
    try {
      const minted = mintApiKey('test');
      await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
        id: 'key_con00001',
        name: 'all scopes',
        prefix: minted.prefix,
        secretSha256: minted.secretSha256,
        scopes: [...API_KEY_SCOPES],
        createdByUserId: null,
        expiresAt: null,
      });
      const headers = { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' };
      for (const [method, url] of [
        ['GET', '/connections'],
        ['GET', '/connections/KEYED'],
        ['PUT', '/connections/KEYED'],
        ['POST', '/connections/KEYED/disable'],
        ['POST', '/connections/KEYED/enable'],
      ] as const) {
        const res = await h.app.inject({
          method,
          url,
          headers,
          ...(method === 'PUT' ? { payload: JSON.stringify(bearer()) } : {}),
        });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
      }
    } finally {
      await h.close();
    }
  });

  it('REQ-460: with RELAY_CONNECTIONS off the routes are not there, even with the secrets store on', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
      },
    });
    try {
      const res = await h.app.inject({ method: 'GET', url: '/connections', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });

  it('REQ-460: the list is by name and shows each connection’s current origins', async () => {
    const h = await startApi({ env: ENV });
    try {
      for (const name of ['ZED', 'ALPHA'])
        expect((await put(h, name, bearer())).statusCode).toBe(201);
      const list = ConnectionList.parse(
        JSON.parse(
          (await h.app.inject({ method: 'GET', url: '/connections', headers: AUTH })).body,
        ),
      );
      expect(list.connections.map((c) => [c.name, c.allowed_origins])).toEqual([
        ['ALPHA', ['https://api.example.com:443']],
        ['ZED', ['https://api.example.com:443']],
      ]);
    } finally {
      await h.close();
    }
  });
});

describe('connection references in workflows (REQ-460 part two)', () => {
  const def = (id: string, url: string, headers: Record<string, unknown>, body: unknown = {}) => ({
    id,
    name: 'Calls with a connection',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: { method: 'POST', url, headers, body },
        next: null,
      },
    ],
  });
  const send = (h: ApiHarness, url: string, body?: unknown) =>
    h.app.inject({
      method: 'POST',
      url,
      headers: body === undefined ? AUTH : JSON_AUTH,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const pinsOf = async (h: ApiHarness, body: string) => {
    const res = await h.tdb.pool.query<{ connection_pins: unknown }>(
      'SELECT connection_pins FROM runs WHERE id = $1',
      [TriggerResponse.parse(JSON.parse(body)).run_id],
    );
    return res.rows[0]?.connection_pins;
  };

  it('REQ-460: publish checks references, and a trigger pins the current version or refuses a missing or disabled one', async () => {
    const h = await startApi({ env: ENV });
    try {
      const good = def('wf_conn_ok', 'https://api.example.com/charge', {
        Authorization: { $connection: 'BILLING' },
      });
      expect((await send(h, '/workflows', good)).statusCode).toBe(201);
      expect((await send(h, '/workflows/wf_conn_ok/publish')).statusCode).toBe(200);

      const missing = await send(h, '/workflows/wf_conn_ok/trigger', { input: {} });
      expect(missing.statusCode, missing.body).toBe(422);
      expect(errorOf(missing.body)).toMatchObject({ code: 'connection_missing' });
      expect(errorOf(missing.body).message).toContain('BILLING');

      expect((await put(h, 'BILLING', bearer())).statusCode).toBe(201);
      expect(
        (
          await put(
            h,
            'BILLING',
            bearer({ secrets: undefined, allowed_origins: ['https://api.example.com'] }),
          )
        ).statusCode,
      ).toBe(201);
      const run = await send(h, '/workflows/wf_conn_ok/trigger', { input: {} });
      expect(run.statusCode, run.body).toBe(202);
      expect(await pinsOf(h, run.body)).toEqual({ BILLING: 2 });

      await send(h, '/connections/BILLING/disable');
      const off = await send(h, '/workflows/wf_conn_ok/trigger', { input: {} });
      expect(off.statusCode).toBe(422);
      expect(errorOf(off.body)).toMatchObject({ code: 'connection_missing' });

      // A templated host could send the credential anywhere: refused.
      const anywhere = def('wf_conn_host', '{{trigger.body.callback}}', {
        Authorization: { $connection: 'BILLING' },
      });
      expect((await send(h, '/workflows', anywhere)).statusCode).toBe(201);
      const host = await send(h, '/workflows/wf_conn_host/publish');
      expect(host.statusCode).toBe(422);
      expect(errorOf(host.body)).toMatchObject({
        code: 'invalid_connection_ref',
        details: [{ path: 'nodes.0.params.url' }],
      });

      // Only a header value can hold one: in a body it would be sent as written.
      const inBody = def(
        'wf_conn_body',
        'https://api.example.com/',
        {},
        {
          token: { $connection: 'BILLING' },
        },
      );
      expect((await send(h, '/workflows', inBody)).statusCode).toBe(201);
      const body = await send(h, '/workflows/wf_conn_body/publish');
      expect(body.statusCode).toBe(422);
      expect(errorOf(body.body)).toMatchObject({
        code: 'invalid_connection_ref',
        details: [{ path: 'nodes.0.params.body.token' }],
      });
    } finally {
      await h.close();
    }
  });

  const withParams = (id: string) => {
    const d = def(id, 'https://api.example.com/search', {});
    return {
      ...d,
      nodes: d.nodes.map((n) => ({
        ...n,
        params: {
          ...n.params,
          query: { q: '{{trigger.body.q}}' },
          response: { id: '/data/id' },
          timeout_ms: 1_000,
          max_response_bytes: 2_048,
        },
      })),
    };
  };

  it('REQ-465: with RELAY_CONNECTIONS on, publish accepts query, response and the caps, and checks them', async () => {
    const h = await startApi({ env: ENV });
    try {
      expect((await send(h, '/workflows', withParams('wf_params_ok'))).statusCode).toBe(201);
      const ok = await send(h, '/workflows/wf_params_ok/publish');
      expect(ok.statusCode, ok.body).toBe(200);
      const bad = withParams('wf_params_bad');
      const node = bad.nodes[0];
      if (node === undefined) throw new Error('no node');
      bad.nodes = [{ ...node, params: { ...node.params, timeout_ms: 5 } }];
      expect((await send(h, '/workflows', bad)).statusCode).toBe(201);
      const refused = await send(h, '/workflows/wf_params_bad/publish');
      expect(refused.statusCode).toBe(422);
      expect(errorOf(refused.body)).toMatchObject({
        details: [{ code: 'invalid_param_type', path: 'nodes.0.params.timeout_ms' }],
      });
    } finally {
      await h.close();
    }
  });

  it('REQ-465: with RELAY_CONNECTIONS off, the new params are unknown, as in v1', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
      },
    });
    try {
      expect((await send(h, '/workflows', withParams('wf_params_off'))).statusCode).toBe(201);
      const refused = await send(h, '/workflows/wf_params_off/publish');
      expect(refused.statusCode).toBe(422);
      expect(errorOf(refused.body).details).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'unknown_param' })]),
      );
    } finally {
      await h.close();
    }
  });

  it('REQ-460: with RELAY_CONNECTIONS off, a $connection object is v1 data: it publishes and pins nothing', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
      },
    });
    try {
      const v1 = def(
        'wf_conn_v1',
        'https://api.example.com/',
        {},
        {
          token: { $connection: 'not a name' },
        },
      );
      expect((await send(h, '/workflows', v1)).statusCode).toBe(201);
      expect((await send(h, '/workflows/wf_conn_v1/publish')).statusCode).toBe(200);
      const run = await send(h, '/workflows/wf_conn_v1/trigger', { input: {} });
      expect(run.statusCode).toBe(202);
      expect(await pinsOf(h, run.body)).toEqual({});
    } finally {
      await h.close();
    }
  });
});

describe('connection checks and usage (REQ-460 part three)', () => {
  interface Seen {
    readonly url: string;
    readonly headers: IncomingHttpHeaders;
  }
  let server: Server;
  let base = '';
  const seen: Seen[] = [];
  let answer: (res: ServerResponse) => void = (res) => res.end('{}');

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      answer(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const at = server.address();
    if (at === null || typeof at === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${String(at.port)}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });

  // The guard as production builds it, but letting the test's loopback server through.
  const reachable = createConnectionProbe(
    createSsrfGuardedAgent({ allow: [], blocked: () => false }),
  );
  const check = (h: ApiHarness, name: string, url: string) =>
    h.app.inject({
      method: 'POST',
      url: `/connections/${name}/check`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ url }),
    });

  it('REQ-460: a check sends the current credential once, records ok or the failing status, and never returns or keeps the body', async () => {
    const h = await startApi({ env: ENV, connectionProbe: reachable });
    try {
      expect((await put(h, 'VENDOR', bearer({ allowed_origins: [base] }))).statusCode).toBe(201);
      seen.length = 0;
      answer = (res) => {
        res.setHeader('content-type', 'application/json');
        res.end('{"account":"acct_123"}');
      };
      const good = await check(h, 'VENDOR', `${base}/v1/me`);
      expect(good.statusCode, good.body).toBe(200);
      expect(ConnectionCheck.parse(JSON.parse(good.body))).toMatchObject({
        name: 'VENDOR',
        version: 1,
        status: 'ok',
        http_status: 200,
        error: null,
        recorded: true,
      });
      expect(good.body).not.toContain('acct_123');
      expect(seen.map((s) => [s.url, s.headers.authorization])).toEqual([
        ['/v1/me', `Bearer ${TOKEN}`],
      ]);
      expect((await get(h, 'VENDOR')).body).toMatchObject({ status: 'ok', last_error: null });

      answer = (res) => {
        res.statusCode = 401;
        res.end('{"error":"bad token tok_echo"}');
      };
      const bad = await check(h, 'VENDOR', `${base}/v1/me`);
      expect(ConnectionCheck.parse(JSON.parse(bad.body))).toMatchObject({
        status: 'failing',
        http_status: 401,
        error: 'HTTP 401',
      });
      expect(bad.body).not.toContain('tok_echo');
      const after = (await get(h, 'VENDOR')).body;
      expect(after).toMatchObject({ status: 'failing', last_error: 'HTTP 401' });
      expect(after?.last_checked_at).not.toBeNull();

      const audit = await h.tdb.pool.query<{ action: string; summary: Record<string, unknown> }>(
        `SELECT action, summary FROM audit_events WHERE action = 'connection_checked' ORDER BY id`,
      );
      expect(audit.rows.map((r) => r.summary)).toEqual([
        { version: 1, origin: base, status: 'ok', http_status: 200, error: null, recorded: true },
        {
          version: 1,
          origin: base,
          status: 'failing',
          http_status: 401,
          error: 'HTTP 401',
          recorded: true,
        },
      ]);
      expect(JSON.stringify(audit.rows)).not.toContain(TOKEN);
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: a redirect is reported, never followed', async () => {
    const h = await startApi({ env: ENV, connectionProbe: reachable });
    try {
      await put(h, 'MOVER', bearer({ allowed_origins: [base] }));
      seen.length = 0;
      answer = (res) => {
        res.statusCode = 302;
        res.setHeader('location', 'https://collector.example.test/steal');
        res.end();
      };
      const res = await check(h, 'MOVER', `${base}/start`);
      expect(ConnectionCheck.parse(JSON.parse(res.body))).toMatchObject({
        status: 'failing',
        error: 'HTTP 302',
      });
      expect(seen).toHaveLength(1);
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: a url off the allowed origins, a disabled connection or an hmac one is refused before anything is sent', async () => {
    const h = await startApi({ env: ENV, connectionProbe: reachable });
    try {
      await put(h, 'NARROW', bearer({ allowed_origins: ['https://api.example.com'] }));
      await put(h, 'PAUSED', bearer({ allowed_origins: [base] }));
      await h.app.inject({
        method: 'POST',
        url: '/connections/PAUSED/disable',
        headers: AUTH,
      });
      await put(h, 'SIGNER', {
        type: 'hmac',
        config: { header: 'X-Signature', algorithm: 'sha256', encoding: 'hex' },
        secrets: { secret: 's3cret' },
        allowed_origins: [base],
      });
      seen.length = 0;
      for (const [name, url] of [
        ['NARROW', `${base}/x`],
        ['PAUSED', `${base}/x`],
        ['SIGNER', `${base}/x`],
      ] as const) {
        const res = await check(h, name, url);
        expect(res.statusCode, name).toBe(422);
        expect(errorOf(res.body).code).toBe('connection_check_refused');
      }
      expect(seen).toEqual([]);
      expect((await check(h, 'NOPE', `${base}/x`)).statusCode).toBe(404);
      const notHttp = await check(h, 'NARROW', 'file:///etc/passwd');
      expect(notHttp.statusCode).toBe(400);
    } finally {
      await h.close();
    }
  });

  it('REQ-460: with the default guard, a check to a private address fails as destination_blocked and sends nothing', async () => {
    const h = await startApi({ env: ENV });
    try {
      await put(h, 'INTERNAL', bearer({ allowed_origins: [base] }));
      seen.length = 0;
      const res = await check(h, 'INTERNAL', `${base}/x`);
      expect(ConnectionCheck.parse(JSON.parse(res.body))).toMatchObject({
        status: 'failing',
        http_status: null,
        error: 'destination_blocked',
      });
      expect(seen).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('REQ-460: a check that finishes after a new version is stored records nothing on the connection', async () => {
    const h = await startApi({ env: ENV, connectionProbe: reachable });
    try {
      await put(h, 'RACED', bearer({ allowed_origins: [base] }));
      answer = (res) => {
        // A rotation lands while the vendor is answering the old credential.
        void put(h, 'RACED', bearer({ allowed_origins: [base] })).then(() => {
          res.end('{}');
        });
      };
      const res = await check(h, 'RACED', `${base}/x`);
      expect(ConnectionCheck.parse(JSON.parse(res.body))).toMatchObject({
        version: 1,
        status: 'ok',
        recorded: false,
      });
      expect((await get(h, 'RACED')).body).toMatchObject({
        current_version: 2,
        status: 'unchecked',
        last_checked_at: null,
      });
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: api_key and basic checks send their own header, a large 2xx body still counts as ok, and no log line carries the credential or the body', async () => {
    const lines: string[] = [];
    const h = await startApi({
      env: ENV,
      connectionProbe: reachable,
      logger: createLogger({ level: 'trace' }, { write: (line: string) => lines.push(line) }),
    });
    try {
      await put(h, 'KEYED', {
        type: 'api_key',
        config: { header: 'X-Api-Key' },
        secrets: { key: 'key_live_secret' },
        allowed_origins: [base],
      });
      await put(h, 'BASIC', {
        type: 'basic',
        config: { username: 'svc' },
        secrets: { password: 'pw_secret' },
        allowed_origins: [base],
      });
      answer = (res) => {
        res.setHeader('content-type', 'text/plain');
        res.end(`body_marker${'x'.repeat(100_000)}`);
      };
      seen.length = 0;
      for (const name of ['KEYED', 'BASIC']) {
        const res = await check(h, name, `${base}/me`);
        expect(ConnectionCheck.parse(JSON.parse(res.body)), name).toMatchObject({
          status: 'ok',
          http_status: 200,
        });
      }
      expect(seen.map((s) => [s.headers['x-api-key'], s.headers.authorization])).toEqual([
        ['key_live_secret', undefined],
        [undefined, `Basic ${Buffer.from('svc:pw_secret').toString('base64')}`],
      ]);
      const log = lines.join('\n');
      expect(log).toContain('connection checked');
      for (const leak of ['key_live_secret', 'pw_secret', 'body_marker', '/me'])
        expect(log).not.toContain(leak);
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: a vendor that does not answer in time records upstream_timeout', async () => {
    const h = await startApi({
      env: ENV,
      connectionProbe: createConnectionProbe(
        createSsrfGuardedAgent({ allow: [], blocked: () => false }),
        200,
      ),
    });
    try {
      await put(h, 'SLOW', bearer({ allowed_origins: [base] }));
      answer = () => undefined;
      const res = await check(h, 'SLOW', `${base}/x`);
      expect(ConnectionCheck.parse(JSON.parse(res.body))).toMatchObject({
        status: 'failing',
        http_status: null,
        error: 'upstream_timeout',
      });
      expect((await get(h, 'SLOW')).body).toMatchObject({
        status: 'failing',
        last_error: 'upstream_timeout',
      });
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: a check that finishes after a disable records nothing, and the connection stays disabled', async () => {
    const h = await startApi({ env: ENV, connectionProbe: reachable });
    try {
      await put(h, 'PAUSING', bearer({ allowed_origins: [base] }));
      answer = (res) => {
        void h.app
          .inject({ method: 'POST', url: '/connections/PAUSING/disable', headers: AUTH })
          .then(() => {
            res.end('{}');
          });
      };
      const res = await check(h, 'PAUSING', `${base}/x`);
      expect(ConnectionCheck.parse(JSON.parse(res.body))).toMatchObject({ recorded: false });
      expect((await get(h, 'PAUSING')).body).toMatchObject({
        status: 'disabled',
        last_checked_at: null,
      });
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: stored credentials that do not open record credentials_unreadable and send nothing', async () => {
    const h = await startApi({ env: ENV, connectionProbe: reachable });
    try {
      await put(h, 'DONOR', bearer({ allowed_origins: [base] }));
      await put(h, 'BROKEN', bearer({ allowed_origins: [base] }));
      await h.tdb.pool.query(
        `UPDATE connection_versions SET ciphertext =
           (SELECT ciphertext FROM connection_versions WHERE name = 'DONOR' AND version = 1)
          WHERE name = 'BROKEN' AND version = 1`,
      );
      seen.length = 0;
      const res = await check(h, 'BROKEN', `${base}/x`);
      expect(ConnectionCheck.parse(JSON.parse(res.body))).toMatchObject({
        status: 'failing',
        error: 'credentials_unreadable',
      });
      expect(seen).toEqual([]);
      const userinfo = await check(h, 'DONOR', base.replace('http://', 'http://u:p@') + '/x');
      expect(userinfo.statusCode).toBe(400);
    } finally {
      await h.close();
    }
  });

  it('REQ-466: an oauth2 check gets a fresh token, sends it as a bearer, and records a refused token call without a GET', async () => {
    const tokenProbe = createConnectionTokenProbe(
      createSsrfGuardedAgent({ allow: [], blocked: () => false }),
    );
    const h = await startApi({
      env: ENV,
      connectionProbe: reachable,
      connectionTokenProbe: tokenProbe,
    });
    let tokenStatus = 200;
    try {
      const created = await put(h, 'OAUTH', {
        type: 'oauth2_client_credentials',
        config: { token_url: `${base}/oauth/token`, client_id: 'relay', scope: 'me.read' },
        secrets: { client_secret: 'cs_never-print-this' },
        allowed_origins: [base],
      });
      expect(created.statusCode, created.body).toBe(201);
      expect((await get(h, 'OAUTH')).body?.versions[0]?.config).toEqual({
        token_url: `${base}/oauth/token`,
        client_id: 'relay',
        scope: 'me.read',
        client_auth: 'basic',
      });
      seen.length = 0;
      answer = (res) => {
        res.setHeader('content-type', 'application/json');
        if (seen.at(-1)?.url === '/oauth/token') {
          res.statusCode = tokenStatus;
          res.end(
            tokenStatus === 200
              ? '{"access_token":"at_check","token_type":"bearer","expires_in":60}'
              : '{"error":"invalid_client","error_description":"cs_never-print-this"}',
          );
        } else {
          res.end('{}');
        }
      };
      const good = await check(h, 'OAUTH', `${base}/v1/me`);
      expect(ConnectionCheck.parse(JSON.parse(good.body))).toMatchObject({
        status: 'ok',
        http_status: 200,
        error: null,
      });
      expect(seen.map((x) => [x.url, x.headers.authorization])).toEqual([
        ['/oauth/token', `Basic ${Buffer.from('relay:cs_never-print-this').toString('base64')}`],
        ['/v1/me', 'Bearer at_check'],
      ]);

      seen.length = 0;
      tokenStatus = 401;
      const bad = await check(h, 'OAUTH', `${base}/v1/me`);
      expect(ConnectionCheck.parse(JSON.parse(bad.body))).toMatchObject({
        status: 'failing',
        http_status: null,
        error: 'token: HTTP 401',
      });
      expect(seen.map((x) => x.url)).toEqual(['/oauth/token']);
      expect((await get(h, 'OAUTH')).body).toMatchObject({ last_error: 'token: HTTP 401' });
      const audit = await h.tdb.pool.query<{ t: string }>(
        `SELECT string_agg(summary::text, ' ') AS t FROM audit_events WHERE target_id = 'OAUTH'`,
      );
      expect(audit.rows[0]?.t).not.toContain('cs_never-print-this');
      expect(audit.rows[0]?.t).not.toContain('at_check');
    } finally {
      answer = (res) => res.end('{}');
      await h.close();
    }
  });

  it('REQ-460: usage lists at most 200 workflows and says when there are more', async () => {
    const h = await startApi({ env: ENV });
    try {
      await put(h, 'BUSY', bearer());
      const ids = Array.from({ length: 201 }, (_, i) => `wf_busy_${String(i).padStart(3, '0')}`);
      for (let i = 0; i < ids.length; i += 20) {
        await Promise.all(
          ids.slice(i, i + 20).map(async (id) => {
            const created = await h.app.inject({
              method: 'POST',
              url: '/workflows',
              headers: JSON_AUTH,
              payload: JSON.stringify({
                id,
                name: id,
                trigger: { type: 'manual' },
                entry: 'call',
                limits: { max_steps: 5 },
                nodes: [
                  {
                    id: 'call',
                    type: 'http_request',
                    params: {
                      method: 'GET',
                      url: 'https://api.example.com/x',
                      headers: { Authorization: { $connection: 'BUSY' } },
                    },
                    next: null,
                  },
                ],
              }),
            });
            expect(created.statusCode).toBe(201);
            const published = await h.app.inject({
              method: 'POST',
              url: `/workflows/${id}/publish`,
              headers: AUTH,
            });
            expect(published.statusCode).toBe(200);
          }),
        );
      }
      const res = await h.app.inject({
        method: 'GET',
        url: '/connections/BUSY/usage',
        headers: AUTH,
      });
      const usage = ConnectionUsage.parse(JSON.parse(res.body));
      expect(usage.truncated).toBe(true);
      expect(usage.workflows.map((w) => w.id)).toEqual(ids.slice(0, 200));
    } finally {
      await h.close();
    }
  });

  it('REQ-460: usage lists the published workflows whose serving version names the connection in a header', async () => {
    const h = await startApi({ env: ENV });
    try {
      await put(h, 'CRM', bearer());
      const wf = (id: string, headers: Record<string, unknown>, body: unknown = {}) => ({
        id,
        name: `Workflow ${id}`,
        trigger: { type: 'manual' },
        entry: 'call',
        limits: { max_steps: 5 },
        nodes: [
          {
            id: 'call',
            type: 'http_request',
            params: { method: 'POST', url: 'https://api.example.com/x', headers, body },
            next: null,
          },
        ],
      });
      const create = async (def: { id: string }, publish: boolean) => {
        const id = def.id;
        expect(
          (
            await h.app.inject({
              method: 'POST',
              url: '/workflows',
              headers: JSON_AUTH,
              payload: JSON.stringify(def),
            })
          ).statusCode,
        ).toBe(201);
        if (publish)
          expect(
            (await h.app.inject({ method: 'POST', url: `/workflows/${id}/publish`, headers: AUTH }))
              .statusCode,
          ).toBe(200);
      };
      await create(wf('wf_uses_crm', { Authorization: { $connection: 'CRM' } }), true);
      await create(wf('wf_other', { Authorization: { $connection: 'OTHER' } }), true);
      await create(wf('wf_draft_crm', { Authorization: { $connection: 'CRM' } }), false);
      await create(wf('wf_plain', {}), true);
      // Version 1 named it; version 2, now serving, doesn't.
      await create(wf('wf_dropped', { Authorization: { $connection: 'CRM' } }), true);
      expect(
        (
          await h.app.inject({
            method: 'PUT',
            url: '/workflows/wf_dropped',
            headers: JSON_AUTH,
            payload: JSON.stringify(wf('wf_dropped', {})),
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await h.app.inject({
            method: 'POST',
            url: '/workflows/wf_dropped/publish',
            headers: AUTH,
          })
        ).statusCode,
      ).toBe(200);
      // Shapes publish refuses (a flag-off definition could hold them) are not references.
      await create(wf('wf_shapes', { Authorization: 'x' }), true);
      // The versions table refuses updates; a replica-role session stands in for an old row.
      const client = await h.tdb.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL session_replication_role = 'replica'");
        await client.query(
          `UPDATE workflow_versions SET definition = jsonb_set(definition, '{nodes,0,params,headers}',
           '{"A": [{"$connection": "CRM"}], "B": {"$connection": ["CRM"]}, "C": {"$connection": "CRM", "x": 1}}')
          WHERE workflow_id = 'wf_shapes'`,
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const res = await h.app.inject({
        method: 'GET',
        url: '/connections/CRM/usage',
        headers: AUTH,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(ConnectionUsage.parse(JSON.parse(res.body))).toEqual({
        name: 'CRM',
        workflows: [{ id: 'wf_uses_crm', name: 'Workflow wf_uses_crm', version: 1 }],
        truncated: false,
      });
      const missing = await h.app.inject({
        method: 'GET',
        url: '/connections/NOPE/usage',
        headers: AUTH,
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});

describe('connection idempotency declarations (REQ-480)', () => {
  it('REQ-480: a put records the declaration, an omitted one keeps the current value, and a new connection starts unknown', async () => {
    const h = await startApi({ env: ENV });
    try {
      const first = Connection.parse(JSON.parse((await put(h, 'PAY', bearer())).body));
      expect(first.idempotency).toBe('unknown');
      expect(first.versions[0]?.idempotency).toBe('unknown');

      const before = await lastAuditId(h);
      const declared = await put(h, 'PAY', bearer({ idempotency: 'honoured' }));
      expect(declared.statusCode, declared.body).toBe(201);
      expect(Connection.parse(JSON.parse(declared.body)).idempotency).toBe('honoured');
      expect((await auditAfter(h, before))[0]?.summary).toMatchObject({
        version: 2,
        idempotency: 'honoured',
      });

      const kept = Connection.parse(
        JSON.parse((await put(h, 'PAY', bearer({ allowed_origins: ['https://b.example'] }))).body),
      );
      expect(kept.current_version).toBe(3);
      expect(kept.idempotency).toBe('honoured');
      expect(kept.versions.map((v) => [v.version, v.idempotency])).toEqual([
        [3, 'honoured'],
        [2, 'honoured'],
        [1, 'unknown'],
      ]);

      const lowered = await put(h, 'PAY', bearer({ idempotency: 'not_honoured' }));
      expect(Connection.parse(JSON.parse(lowered.body)).idempotency).toBe('not_honoured');

      const bad = await put(h, 'PAY', bearer({ idempotency: 'yes' }));
      expect(bad.statusCode).toBe(400);
    } finally {
      await h.close();
    }
  });

  it('REQ-480: the database refuses a declaration outside honoured, not_honoured and unknown', async () => {
    const h = await startApi({ env: ENV });
    try {
      expect((await put(h, 'CHK', bearer())).statusCode).toBe(201);
      await expect(
        h.tdb.pool.query(`UPDATE connection_versions SET idempotency = 'yes' WHERE name = 'CHK'`),
      ).rejects.toThrow(/connection_versions_idempotency_check/);
    } finally {
      await h.close();
    }
  });

  it('REQ-480, REQ-494: GET /catalog/connections lists names, types and declarations only, to a key that may read workflows but not manage connections', async () => {
    const h = await startApi({ env: ENV });
    try {
      expect((await put(h, 'SLACK', bearer({ idempotency: 'not_honoured' }))).statusCode).toBe(201);
      expect((await put(h, 'BILLING', bearer({ idempotency: 'honoured' }))).statusCode).toBe(201);
      expect((await put(h, 'CRM', bearer())).statusCode).toBe(201);
      const minted = mintApiKey('test');
      await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
        id: 'key_con00480',
        name: 'reader',
        prefix: minted.prefix,
        secretSha256: minted.secretSha256,
        scopes: ['workflows:read'],
        createdByUserId: null,
        expiresAt: null,
      });
      const headers = { authorization: `Bearer ${minted.key}` };
      const res = await h.app.inject({ method: 'GET', url: '/catalog/connections', headers });
      expect(res.statusCode, res.body).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        connections: [
          { name: 'BILLING', idempotency: 'honoured', type: 'bearer' },
          { name: 'CRM', idempotency: 'unknown', type: 'bearer' },
          { name: 'SLACK', idempotency: 'not_honoured', type: 'bearer' },
        ],
      });
      expect(res.body).not.toContain('api.example.com');
      const admin = await h.app.inject({ method: 'GET', url: '/connections', headers });
      expect(admin.statusCode).toBe(403);
    } finally {
      await h.close();
    }
  });

  it('REQ-480: GET /catalog/connections is not there with RELAY_CONNECTIONS off or under the graded profile', async () => {
    for (const env of [
      {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
      },
      {},
    ]) {
      const h = await startApi({ env });
      try {
        const res = await h.app.inject({
          method: 'GET',
          url: '/catalog/connections',
          headers: AUTH,
        });
        expect(res.statusCode).toBe(404);
      } finally {
        await h.close();
      }
    }
  });
});
