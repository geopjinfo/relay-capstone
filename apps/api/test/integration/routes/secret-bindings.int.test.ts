import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiKeyList,
  CreatedApiKey,
  ErrorBody,
  ProductionRunResponse,
  SecretBindingList,
  TriggerResponse,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const KEK = Buffer.alloc(32, 5).toString('base64');
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK,
  RELAY_API_KEYS: 'true',
  RELAY_SECRET_BINDINGS: 'true',
};
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const definition = (id: string) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'charge',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'charge',
      type: 'http_request',
      params: {
        method: 'POST',
        url: 'https://api.example.test/charges',
        headers: { Authorization: { $secret: 'STRIPE_KEY' } },
        body: { amount: 1 },
      },
      next: null,
    },
  ],
});

function send(
  h: ApiHarness,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  body?: unknown,
  headers: Record<string, string> = AUTH,
) {
  return h.app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function runRow(h: ApiHarness, runId: string) {
  const res = await h.tdb.pool.query<{
    secret_pins: unknown;
    secret_binding: unknown;
    required_features: string[];
  }>('SELECT secret_pins, secret_binding, required_features FROM runs WHERE id = $1', [runId]);
  return res.rows[0];
}

describe('per-tenant secret bindings (production, RELAY_SECRET_BINDINGS)', () => {
  let h: ApiHarness;
  let acmeKey = '';
  let globexKey = '';
  let plainKey = '';

  async function key(name: string, tenant?: string): Promise<string> {
    const res = await send(h, 'POST', '/api-keys', {
      name,
      scopes: ['workflows:read', 'runs:read', 'runs:write'],
      ...(tenant === undefined ? {} : { tenant }),
    });
    expect(res.statusCode, res.body).toBe(201);
    const created = CreatedApiKey.parse(JSON.parse(res.body));
    expect(created.tenant).toBe(tenant);
    return created.key;
  }

  beforeAll(async () => {
    h = await startApi({ env: ENV });
    for (const [name, value] of [
      ['STRIPE_KEY', 'sk_shared'],
      ['STRIPE_KEY_ACME', 'sk_acme'],
      ['STRIPE_KEY_GLOBEX', 'sk_globex'],
    ] as const) {
      const put = await send(h, 'PUT', `/secrets/${name}`, { value });
      expect(put.statusCode, put.body).toBe(201);
    }
    expect((await send(h, 'POST', '/workflows', definition('wf_pay'))).statusCode).toBe(201);
    expect((await send(h, 'POST', '/workflows/wf_pay/publish')).statusCode).toBe(200);
    acmeKey = await key('acme', 'acme');
    globexKey = await key('globex', 'globex');
    plainKey = await key('plain');
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-384: a key lists its tenant, and a bad tenant label is refused', async () => {
    const list = await send(h, 'GET', '/api-keys');
    const keys = ApiKeyList.parse(JSON.parse(list.body)).api_keys;
    expect(keys.find((k) => k.name === 'acme')?.tenant).toBe('acme');
    expect(keys.find((k) => k.name === 'plain')).not.toHaveProperty('tenant');
    const bad = await send(h, 'POST', '/api-keys', {
      name: 'bad',
      scopes: ['runs:write'],
      tenant: 'Not A Tenant',
    });
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-384: bindings are set per tenant, checked against the store, listed by name only and audited', async () => {
    const unknown = await send(h, 'PUT', '/workflows/wf_pay/secret-bindings/acme', {
      bindings: { STRIPE_KEY: 'NO_SUCH_SECRET' },
    });
    expect(unknown.statusCode, unknown.body).toBe(422);
    expect(errorOf(unknown.body)).toMatchObject({ code: 'secret_missing' });

    for (const [tenant, bound] of [
      ['acme', 'STRIPE_KEY_ACME'],
      ['globex', 'STRIPE_KEY_GLOBEX'],
    ] as const) {
      const res = await send(h, 'PUT', `/workflows/wf_pay/secret-bindings/${tenant}`, {
        bindings: { STRIPE_KEY: bound },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    const listed = SecretBindingList.parse(
      JSON.parse((await send(h, 'GET', '/workflows/wf_pay/secret-bindings')).body),
    );
    expect(listed.tenants.map((t) => [t.tenant, t.bindings])).toEqual([
      ['acme', { STRIPE_KEY: 'STRIPE_KEY_ACME' }],
      ['globex', { STRIPE_KEY: 'STRIPE_KEY_GLOBEX' }],
    ]);
    expect(JSON.stringify(listed)).not.toContain('sk_');

    const audit = await h.tdb.pool.query<{ summary: Record<string, unknown> }>(
      `SELECT summary FROM audit_events WHERE action = 'secret_bindings_set' ORDER BY id`,
    );
    expect(audit.rows.map((r) => r.summary)).toEqual([
      { tenant: 'acme', before: {}, after: { STRIPE_KEY: 'STRIPE_KEY_ACME' } },
      { tenant: 'globex', before: {}, after: { STRIPE_KEY: 'STRIPE_KEY_GLOBEX' } },
    ]);

    const other = await send(h, 'PUT', '/workflows/wf_nope/secret-bindings/acme', {
      bindings: {},
    });
    expect(other.statusCode).toBe(404);
  });

  it('REQ-384: a tenant key’s run pins its bound secret, records the tenant and needs secret_bindings; an untenanted key’s run is unchanged', async () => {
    const acme = await send(
      h,
      'POST',
      '/workflows/wf_pay/trigger',
      { input: {} },
      {
        authorization: `Bearer ${acmeKey}`,
      },
    );
    expect(acme.statusCode, acme.body).toBe(202);
    const acmeRun = await runRow(h, TriggerResponse.parse(JSON.parse(acme.body)).run_id);
    expect(acmeRun?.secret_pins).toEqual({ STRIPE_KEY: 1 });
    expect(acmeRun?.secret_binding).toEqual({
      tenant: 'acme',
      aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' },
    });
    expect(acmeRun?.required_features).toEqual(['secret_bindings', 'secret_refs']);

    const plain = await send(
      h,
      'POST',
      '/workflows/wf_pay/trigger',
      { input: {} },
      {
        authorization: `Bearer ${plainKey}`,
      },
    );
    expect(plain.statusCode, plain.body).toBe(202);
    const plainRun = await runRow(h, TriggerResponse.parse(JSON.parse(plain.body)).run_id);
    expect(plainRun?.secret_binding).toBeNull();
    expect(plainRun?.required_features).toEqual(['secret_refs']);
  });

  it("REQ-384: a member reads a tenant run's binding by name, an API key never does, and an untenanted run has none", async () => {
    const start = async (key: string) => {
      const res = await send(
        h,
        'POST',
        '/workflows/wf_pay/trigger',
        { input: {} },
        {
          authorization: `Bearer ${key}`,
        },
      );
      expect(res.statusCode, res.body).toBe(202);
      return TriggerResponse.parse(JSON.parse(res.body)).run_id;
    };
    const read = async (url: string, headers: Record<string, string> = AUTH) => {
      const res = await send(h, 'GET', url, undefined, headers);
      expect(res.statusCode, res.body).toBe(200);
      return ProductionRunResponse.parse(JSON.parse(res.body));
    };
    const acmeRun = await start(acmeKey);
    const binding = { tenant: 'acme', aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' } };
    expect((await read(`/runs/${acmeRun}`)).secret_binding).toEqual(binding);
    expect((await read(`/runs/${acmeRun}?steps=summary`)).secret_binding).toEqual(binding);
    // A key with runs:read, even the tenant's own, learns neither the tenant nor its names.
    for (const key of [acmeKey, globexKey, plainKey]) {
      const res = await send(h, 'GET', `/runs/${acmeRun}`, undefined, {
        authorization: `Bearer ${key}`,
      });
      expect(res.body).not.toContain('STRIPE_KEY_ACME');
      expect(res.body).not.toContain('"secret_binding"');
    }
    const plainRun = await read(`/runs/${await start(plainKey)}`);
    expect(plainRun).not.toHaveProperty('secret_binding');
  });

  it('REQ-384: a binding row is never shown where the flag is off, so the strict graded run still parses', async () => {
    const graded = await startApi({ database: h.tdb });
    try {
      const run = await h.tdb.pool.query<{ id: string }>(
        `SELECT id FROM runs WHERE secret_binding IS NOT NULL LIMIT 1`,
      );
      const id = run.rows[0]?.id ?? '';
      expect(id).not.toBe('');
      for (const url of [`/runs/${id}`, `/runs/${id}?steps=summary`]) {
        const res = await graded.app.inject({ method: 'GET', url, headers: AUTH });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.body).not.toContain('secret_binding');
      }
    } finally {
      await graded.close();
    }
  });

  it('REQ-384: once any tenant binds a name, a tenant without a binding for it is refused 422 and no run exists', async () => {
    const removed = await send(h, 'PUT', '/workflows/wf_pay/secret-bindings/globex', {
      bindings: {},
    });
    expect(removed.statusCode).toBe(200);
    expect(SecretBindingList.parse(JSON.parse(removed.body)).tenants.map((t) => t.tenant)).toEqual([
      'acme',
    ]);
    const before = await h.tdb.pool.query<{ n: string }>('SELECT count(*)::text AS n FROM runs');
    const res = await send(
      h,
      'POST',
      '/workflows/wf_pay/trigger',
      { input: {} },
      {
        authorization: `Bearer ${globexKey}`,
      },
    );
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body)).toMatchObject({ code: 'secret_missing' });
    const after = await h.tdb.pool.query<{ n: string }>('SELECT count(*)::text AS n FROM runs');
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it('REQ-384: a put to the bound secret after the trigger doesn’t change the queued run’s pin', async () => {
    const res = await send(
      h,
      'POST',
      '/workflows/wf_pay/trigger',
      { input: {} },
      {
        authorization: `Bearer ${acmeKey}`,
      },
    );
    const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
    expect(
      (await send(h, 'PUT', '/secrets/STRIPE_KEY_ACME', { value: 'sk_acme_2' })).statusCode,
    ).toBe(201);
    expect((await runRow(h, runId))?.secret_pins).toEqual({ STRIPE_KEY: 1 });
  });
});

describe('per-tenant secret bindings off', () => {
  it('REQ-384: with the flag off the routes don’t exist and a key can’t carry a tenant', async () => {
    const h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK,
        RELAY_API_KEYS: 'true',
      },
    });
    try {
      expect((await send(h, 'GET', '/workflows/wf_any/secret-bindings')).statusCode).toBe(404);
      const tenant = await send(h, 'POST', '/api-keys', {
        name: 'acme',
        scopes: ['runs:write'],
        tenant: 'acme',
      });
      expect(tenant.statusCode, tenant.body).toBe(400);
      expect(errorOf(tenant.body).message).toContain('RELAY_SECRET_BINDINGS');
    } finally {
      await h.close();
    }
  });

  it('REQ-384: the graded profile refuses the flag, so its hooks and triggers never meet a binding', async () => {
    await expect(
      startApi({ env: { RELAY_PROFILE: 'graded', RELAY_SECRET_BINDINGS: 'true' } }),
    ).rejects.toThrow();
  });

  it('REQ-384: boot refuses RELAY_SECRET_BINDINGS without RELAY_SECRETS', async () => {
    await expect(
      startApi({ env: { RELAY_PROFILE: 'production', RELAY_SECRET_BINDINGS: 'true' } }),
    ).rejects.toThrow(/RELAY_SECRET_BINDINGS/);
  });
});
