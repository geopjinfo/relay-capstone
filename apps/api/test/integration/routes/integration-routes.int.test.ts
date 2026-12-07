import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  Integration,
  IntegrationList,
  IntegrationOperation,
  INTEGRATION_SPEC_MAX_CHARS,
} from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { compileCheck, type Json, type JsonObject } from '@relay/openapi-import';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createLogger } from '../../../src/observability/logger.js';
import type { SpecImporter } from '../../../src/openapi-import-worker.js';
import type { SpecFetcher } from '../../../src/services/integration-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const ENV = { RELAY_PROFILE: 'production', RELAY_OPENAPI_IMPORT: 'true' };
const fixture = (name: string) =>
  readFileSync(
    new URL(`../../../../../packages/openapi-import/test/unit/fixtures/${name}`, import.meta.url),
    'utf8',
  );
const PETS_JSON = fixture('pets-3.0.json');
const PETS_YAML = fixture('pets-3.1.yaml');
/** The wire's JSON, re-read as the importer's own types. */
function toJson(v: unknown): Json {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    return v;
  if (Array.isArray(v)) return v.map(toJson);
  if (typeof v === 'object') return asJsonObject(v);
  throw new Error(`not JSON: ${typeof v}`);
}
function asJsonObject(v: object): JsonObject {
  return Object.fromEntries<Json>(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
}
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

function put(h: ApiHarness, name: string, spec: string) {
  return h.app.inject({
    method: 'PUT',
    url: `/integrations/${name}`,
    headers: JSON_AUTH,
    payload: JSON.stringify({ spec }),
  });
}

async function auditRows(h: ApiHarness) {
  const res = await h.tdb.pool.query<{
    area: string;
    action: string;
    target_id: string | null;
    summary: Record<string, unknown>;
  }>(
    `SELECT area, action, target_id, summary FROM audit_events
      WHERE action = 'integration_version_added' ORDER BY id`,
  );
  return res.rows;
}

async function count(h: ApiHarness, table: string, name: string): Promise<number> {
  const res = await h.tdb.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE name = $1`,
    [name],
  );
  return res.rows[0]?.n ?? 0;
}

describe('/integrations (production profile, RELAY_OPENAPI_IMPORT on)', () => {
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

  it('REQ-493: a JSON spec is stored as version 1 with its operations in spec order, and audited without the spec', async () => {
    const res = await put(h, 'Pets', PETS_JSON);
    expect(res.statusCode, res.body).toBe(201);
    const made = Integration.parse(JSON.parse(res.body));
    expect(made).toMatchObject({
      name: 'Pets',
      current_version: 1,
      title: 'Pets',
      api_version: '1.2.0',
      openapi: '3.0.3',
      servers: ['https://pets.example.com/v1'],
      operation_count: 4,
    });
    expect(made.operations).toEqual([
      { id: 'listPets', name: 'List pets', method: 'get', path: '/pets', tags: [] },
      { id: 'createPet', name: 'Add a pet', method: 'post', path: '/pets', tags: [] },
      { id: 'showPet', name: 'Show one pet', method: 'get', path: '/pets/{petId}', tags: [] },
      { id: 'deletePet', name: 'deletePet', method: 'delete', path: '/pets/{petId}', tags: [] },
    ]);
    expect(made.versions).toEqual([expect.objectContaining({ version: 1, operation_count: 4 })]);
    const audit = await auditRows(h);
    expect(audit.map((a) => [a.area, a.target_id])).toEqual([['platform', 'Pets']]);
    expect(audit[0]?.summary).toMatchObject({ version: 1, operation_count: 4, skipped_count: 0 });
    expect(audit[0]?.summary['spec_sha256']).toBe(made.versions[0]?.spec_sha256);
    expect(JSON.stringify(audit)).not.toContain('petId');
    expect(logLines.join('\n')).toContain('integration version stored');
  });

  it('REQ-493: a YAML spec under the same name becomes version 2; the same text again stores nothing and answers 200', async () => {
    const second = await put(h, 'Pets', PETS_YAML);
    expect(second.statusCode, second.body).toBe(201);
    expect(Integration.parse(JSON.parse(second.body))).toMatchObject({
      current_version: 2,
      openapi: '3.1.0',
    });
    const before = (await auditRows(h)).length;
    const again = await put(h, 'Pets', PETS_YAML);
    expect(again.statusCode, again.body).toBe(200);
    const kept = Integration.parse(JSON.parse(again.body));
    expect(kept.current_version).toBe(2);
    expect(kept.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(await auditRows(h)).toHaveLength(before);
    expect(await count(h, 'integration_versions', 'Pets')).toBe(2);
  });

  it('REQ-493: list and get show the current version; an unknown name is 404', async () => {
    const list = await h.app.inject({ method: 'GET', url: '/integrations', headers: AUTH });
    expect(list.statusCode).toBe(200);
    expect(IntegrationList.parse(JSON.parse(list.body)).integrations).toEqual([
      expect.objectContaining({ name: 'Pets', current_version: 2, operation_count: 4 }),
    ]);
    const missing = await h.app.inject({ method: 'GET', url: '/integrations/Nope', headers: AUTH });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
  });

  it('REQ-493: an operation read carries the defs it reaches and checks that the engine grammar compiles; an unknown operation is 404', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/integrations/Pets/operations/createPet',
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(200);
    const op = IntegrationOperation.parse(JSON.parse(res.body));
    expect(op).toMatchObject({ integration: 'Pets', version: 2, method: 'post', path: '/pets' });
    expect(Object.keys(op.defs).sort()).toEqual(['NewPet', 'Pet']);
    const params = compileCheck(asJsonObject(op.params_check));
    if (!params.ok) throw new Error(params.reason);
    expect(params.validate({ value: { body: { name: 'Rex', kind: 'dog' } } })).toBe(true);
    expect(params.validate({ value: { body: { kind: 'dog' } } })).toBe(false);
    const output = compileCheck(asJsonObject(op.output_check));
    expect(output.ok).toBe(true);

    const del = await h.app.inject({
      method: 'GET',
      url: '/integrations/Pets/operations/deletePet',
      headers: AUTH,
    });
    expect(IntegrationOperation.parse(JSON.parse(del.body)).defs).toEqual({});
    const unknown = await h.app.inject({
      method: 'GET',
      url: '/integrations/Pets/operations/nope',
      headers: AUTH,
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('REQ-493: a refused spec answers 422 spec_refused with the importer code, and stores nothing', async () => {
    const remote = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Remote', version: '1' },
      paths: {
        '/x': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': { schema: { $ref: 'https://evil.example/s.json' } },
                },
              },
            },
          },
        },
      },
    });
    const res = await put(h, 'Remote', remote);
    expect(res.statusCode, res.body).toBe(422);
    const error = errorOf(res.body);
    expect(error.code).toBe('spec_refused');
    expect(error.details).toEqual([expect.objectContaining({ code: 'remote_ref', path: 'spec' })]);
    expect(await count(h, 'integrations', 'Remote')).toBe(0);

    const swagger = await put(h, 'Old', '{"swagger": "2.0", "info": {}, "paths": {}}');
    expect(swagger.statusCode).toBe(422);
    expect(errorOf(swagger.body).details?.[0]?.code).toBe('unsupported_version');
  });

  it('REQ-493: a bad name or a spec over the cap is refused before anything is imported', async () => {
    const badName = await put(h, '1pets', PETS_JSON);
    expect(badName.statusCode).toBe(400);
    const huge = await put(h, 'Huge', 'x'.repeat(INTEGRATION_SPEC_MAX_CHARS + 1));
    expect(huge.statusCode).toBe(400);
    expect(errorOf(huge.body).code).toBe('invalid_request');
  });

  it("REQ-496: a JSON spec the size of GitHub's fits the route body limit and imports on the thread", async () => {
    const properties = Object.fromEntries(
      Array.from({ length: 13 }, (_, p) => [
        `field_${String(p)}`,
        { type: 'string', maxLength: 80, description: 'd'.repeat(120) },
      ]),
    );
    const schema = { type: 'object', properties };
    const paths = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => [
        `/things/${String(i)}`,
        {
          post: {
            operationId: `make_${String(i)}`,
            description: 'x'.repeat(900),
            requestBody: { content: { 'application/json': { schema } } },
            responses: {
              '200': { description: 'ok', content: { 'application/json': { schema } } },
            },
          },
        },
      ]),
    );
    const spec = JSON.stringify(
      { openapi: '3.1.0', info: { title: 'Big', version: '1' }, paths },
      null,
      1,
    );
    // GitHub's REST spec is 14.5 MB, and 15.7 MB once escaped into the request body.
    expect(spec.length).toBeGreaterThan(14_548_958);
    expect(JSON.stringify({ spec }).length).toBeGreaterThan(15_739_902);
    const res = await put(h, 'Big', spec);
    expect(res.statusCode, res.body.slice(0, 300)).toBe(201);
    expect(await count(h, 'integration_operations', 'Big')).toBe(2000);
  }, 60_000);

  it('REQ-493: a spec holding a NUL character is refused as spec_refused, not a 500', async () => {
    const spec = PETS_JSON.replace('"title": "Pets"', '"title": "Pets\\u0000"');
    expect(spec).not.toBe(PETS_JSON);
    const res = await put(h, 'Nul', spec);
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body).details?.[0]?.code).toBe('invalid_document');
    expect(await count(h, 'integrations', 'Nul')).toBe(0);
  });

  it('REQ-493: an emoji where the importer cuts a long summary still imports', async () => {
    const summary = `${'a'.repeat(118)}\u{1F600} and more`;
    const spec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Emoji', version: '1' },
      paths: { '/e': { get: { operationId: 'getE', summary, responses: {} } } },
    });
    const res = await put(h, 'Emoji', spec);
    expect(res.statusCode, res.body).toBe(201);
    expect(Integration.parse(JSON.parse(res.body)).operations[0]?.name).toBe(`${'a'.repeat(118)}…`);
  });

  it('REQ-493: a spec holding an unpaired surrogate is refused as spec_refused', async () => {
    const res = await put(h, 'Lone', PETS_JSON.replace('"title": "Pets"', '"title": "P\\ud800"'));
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body).details?.[0]?.code).toBe('invalid_document');
  });

  it('REQ-493: a refusal is logged by its code, never with spec text', async () => {
    const marker = 'sk_live_never_log_this';
    const res = await put(h, 'Leak', `{"openapi": "${marker}", "info": {}, "paths": {}}`);
    expect(res.statusCode).toBe(422);
    const logged = logLines.join('\n');
    expect(logged).toContain('"refusal":"unsupported_version"');
    expect(logged).not.toContain(marker);
  });

  it('REQ-493: a key with workflows:read reads integrations but cannot import one', async () => {
    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_int00493',
      name: 'reader',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: null,
      expiresAt: null,
    });
    const headers = { authorization: `Bearer ${minted.key}`, 'content-type': 'application/json' };
    const read = await h.app.inject({ method: 'GET', url: '/integrations/Pets', headers });
    expect(read.statusCode, read.body).toBe(200);
    const write = await h.app.inject({
      method: 'PUT',
      url: '/integrations/Pets',
      headers,
      payload: JSON.stringify({ spec: PETS_JSON }),
    });
    expect(write.statusCode).toBe(403);
    expect(errorOf(write.body).code).toBe('forbidden');
  });
});

describe('/integrations operation auth and tags (REQ-494 part two)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: ENV });
  });
  afterAll(async () => {
    await h.close();
  });

  const shop = (summary: string) =>
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Shop', version: '1' },
      servers: [{ url: 'https://api.shop.example.com/v1' }],
      security: [{ token: [] }],
      paths: {
        '/refunds': {
          post: {
            operationId: 'createRefund',
            summary,
            tags: ['Refunds', 'Money'],
            security: [{ token: [] }, { key: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/health': {
          get: { operationId: 'health', security: [], responses: { '200': { description: 'ok' } } },
        },
        '/legacy': {
          get: {
            operationId: 'legacy',
            security: [{ cookie: [] }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
      components: {
        securitySchemes: {
          token: { type: 'http', scheme: 'bearer' },
          key: { type: 'apiKey', in: 'header', name: 'X-Shop-Key' },
          cookie: { type: 'apiKey', in: 'cookie', name: 'sid' },
          unused: { type: 'http', scheme: 'basic' },
        },
      },
    });

  const op = async (id: string, query = '') => {
    const res = await h.app.inject({
      method: 'GET',
      url: `/integrations/Shop/operations/${id}${query}`,
      headers: AUTH,
    });
    return { status: res.statusCode, body: res.body };
  };

  it('REQ-494: the detail lists each operation tags and the version security schemes', async () => {
    const res = await put(h, 'Shop', shop('Refund a charge'));
    expect(res.statusCode, res.body).toBe(201);
    const shopDetail = Integration.parse(JSON.parse(res.body));
    expect(shopDetail.operations.map((o) => [o.id, o.tags])).toEqual([
      ['createRefund', ['Refunds', 'Money']],
      ['health', []],
      ['legacy', []],
    ]);
    expect(shopDetail.auth_schemes).toEqual([
      { name: 'token', scheme: { kind: 'bearer', connection_types: ['bearer'] } },
      {
        name: 'key',
        scheme: { kind: 'api_key', connection_types: ['api_key'], header: 'x-shop-key' },
      },
      {
        name: 'cookie',
        scheme: { kind: 'unsupported', connection_types: [], reason: 'an API key in the cookie' },
      },
      { name: 'unused', scheme: { kind: 'basic', connection_types: ['basic'] } },
    ]);
  });

  it('REQ-494: an operation read carries its servers, security and only the schemes it names', async () => {
    const refund = await op('createRefund');
    expect(refund.status, refund.body).toBe(200);
    expect(IntegrationOperation.parse(JSON.parse(refund.body))).toMatchObject({
      servers: ['https://api.shop.example.com/v1'],
      tags: ['Refunds', 'Money'],
      security: [['token'], ['key']],
      auth_schemes: [
        { name: 'token', scheme: { kind: 'bearer', connection_types: ['bearer'] } },
        {
          name: 'key',
          scheme: { kind: 'api_key', connection_types: ['api_key'], header: 'x-shop-key' },
        },
      ],
    });
    const health = IntegrationOperation.parse(JSON.parse((await op('health')).body));
    expect([health.security, health.auth_schemes]).toEqual([[], []]);
  });

  it('REQ-494: version reads a pinned version; a missing version or a bad one is 404 or 400', async () => {
    const second = await put(h, 'Shop', shop('Refund a charge, fully or in part'));
    expect(second.statusCode, second.body).toBe(201);
    const pinned = IntegrationOperation.parse(
      JSON.parse((await op('createRefund', '?version=1')).body),
    );
    expect([pinned.version, pinned.name]).toEqual([1, 'Refund a charge']);
    const current = IntegrationOperation.parse(JSON.parse((await op('createRefund')).body));
    expect([current.version, current.name]).toEqual([2, 'Refund a charge, fully or in part']);
    expect((await op('createRefund', '?version=9')).status).toBe(404);
    for (const bad of ['?version=0', '?version=1e2', '?version=x'])
      expect((await op('createRefund', bad)).status).toBe(400);
  });

  it('REQ-494: a version from before auth was kept reads as unknown, and the same text again records it', async () => {
    await h.tdb.pool.query(
      `UPDATE integration_versions SET auth_schemes = NULL WHERE name = 'Shop' AND version = 2`,
    );
    const before = Integration.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/integrations/Shop', headers: AUTH })).body,
      ),
    );
    expect(before.auth_schemes).toBeNull();
    const unknown = IntegrationOperation.parse(JSON.parse((await op('createRefund')).body));
    expect(unknown.auth_schemes).toBeNull();
    expect(unknown).not.toHaveProperty('security');

    const audited = (await auditRows(h)).length;
    const again = await put(h, 'Shop', shop('Refund a charge, fully or in part'));
    expect(again.statusCode, again.body).toBe(201);
    const recorded = Integration.parse(JSON.parse(again.body));
    expect(recorded.current_version).toBe(3);
    expect(recorded.auth_schemes).not.toBeNull();
    const rows = await auditRows(h);
    expect(rows).toHaveLength(audited + 1);
    expect(rows.at(-1)).toMatchObject({ target_id: 'Shop', summary: { version: 3 } });
    const same = await put(h, 'Shop', shop('Refund a charge, fully or in part'));
    expect(same.statusCode).toBe(200);
    expect(await auditRows(h)).toHaveLength(audited + 1);
  });

  it('REQ-494: a scheme named __proto__ is served as a plain entry the operation security can name', async () => {
    const text = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Proto', version: '1' },
      security: [{ PROTO: [] }],
      paths: { '/x': { get: { operationId: 'x', responses: { '200': { description: 'ok' } } } } },
      components: { securitySchemes: { PROTO: { type: 'http', scheme: 'bearer' } } },
    }).replaceAll('"PROTO"', '"__proto__"');
    const res = await put(h, 'Proto', text);
    expect(res.statusCode, res.body).toBe(201);
    expect(Integration.parse(JSON.parse(res.body)).auth_schemes).toEqual([
      { name: '__proto__', scheme: { kind: 'bearer', connection_types: ['bearer'] } },
    ]);
    const read = await h.app.inject({
      method: 'GET',
      url: '/integrations/Proto/operations/x',
      headers: AUTH,
    });
    const op = IntegrationOperation.parse(JSON.parse(read.body));
    expect(op.security).toEqual([['__proto__']]);
    expect(op.auth_schemes?.map((a) => a.name)).toEqual(['__proto__']);
  });
});

describe('/integrations import limits', () => {
  it('REQ-493: when every import slot is taken the put answers 429 with Retry-After', async () => {
    const busy: SpecImporter = () =>
      Promise.resolve({
        ok: false,
        code: 'import_busy',
        message: 'the api is already running 1 import',
      });
    const h = await startApi({ env: ENV, specImporter: busy });
    try {
      const res = await put(h, 'Pets', PETS_JSON);
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('5');
      expect(errorOf(res.body).code).toBe('rate_limited');
    } finally {
      await h.close();
    }
  });

  it.each(['import_timeout', 'import_crashed'] as const)(
    'REQ-493: an import that ends %s is refused as spec_refused and stores nothing',
    async (code) => {
      const stopped: SpecImporter = () =>
        Promise.resolve({ ok: false, code, message: 'the import stopped' });
      const h = await startApi({ env: ENV, specImporter: stopped });
      try {
        const res = await put(h, 'Pets', PETS_JSON);
        expect(res.statusCode).toBe(422);
        expect(errorOf(res.body).details?.[0]?.code).toBe(code);
        expect(await count(h, 'integrations', 'Pets')).toBe(0);
      } finally {
        await h.close();
      }
    },
  );

  it('REQ-493: the routes are absent unless RELAY_OPENAPI_IMPORT is on', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      const res = await h.app.inject({ method: 'GET', url: '/integrations', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});

describe('/integrations by URL (REQ-493 part three)', () => {
  let h: ApiHarness;
  const fetched: string[] = [];
  const bodies = new Map<string, string>([
    ['https://specs.example.com/pets.json', PETS_JSON],
    ['https://specs.example.com/pets.yaml', PETS_YAML],
  ]);
  const fetcher: SpecFetcher = (url) => {
    fetched.push(url);
    const key = url.split('?')[0] ?? url;
    const text = bodies.get(key);
    return Promise.resolve(
      text === undefined
        ? { ok: false, code: 'fetch_failed', message: 'the spec URL answered 404' }
        : { ok: true, text },
    );
  };
  const putUrl = (name: string, url: string) =>
    h.app.inject({
      method: 'PUT',
      url: `/integrations/${name}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ url }),
    });
  beforeAll(async () => {
    h = await startApi({ env: ENV, specFetcher: fetcher });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-493: a spec fetched from a URL is stored with its source URL, minus the query, in the answer and the audit row', async () => {
    const res = await putUrl('Pets', 'https://specs.example.com/pets.json?sig=secret-token#frag');
    expect(res.statusCode, res.body).toBe(201);
    const made = Integration.parse(JSON.parse(res.body));
    expect(made.source_url).toBe('https://specs.example.com/pets.json');
    expect(made.versions[0]?.source_url).toBe('https://specs.example.com/pets.json');
    expect(made.operation_count).toBe(4);
    expect(fetched).toEqual(['https://specs.example.com/pets.json?sig=secret-token#frag']);
    const audit = await auditRows(h);
    expect(audit[0]?.summary['source_url']).toBe('https://specs.example.com/pets.json');
    expect(JSON.stringify(audit)).not.toContain('secret-token');
    const stored = await h.tdb.pool.query<{ source_url: string | null }>(
      `SELECT source_url FROM integration_versions WHERE name = 'Pets'`,
    );
    expect(stored.rows).toEqual([{ source_url: 'https://specs.example.com/pets.json' }]);
  });

  it('REQ-493: the same text by URL stores nothing; an inline spec after it has no source URL', async () => {
    const again = await putUrl('Pets', 'https://specs.example.com/pets.json');
    expect(again.statusCode).toBe(200);
    const inline = await put(h, 'Pets', PETS_YAML);
    expect(inline.statusCode).toBe(201);
    const made = Integration.parse(JSON.parse(inline.body));
    expect(made.source_url).toBeNull();
    expect(made.versions.map((v) => v.source_url)).toEqual([
      null,
      'https://specs.example.com/pets.json',
    ]);
  });

  it('REQ-493: a URL that fails to fetch is 422 spec_refused at path url, and stores nothing', async () => {
    const res = await putUrl('Missing', 'https://specs.example.com/nope.json');
    expect(res.statusCode).toBe(422);
    const error = errorOf(res.body);
    expect(error.code).toBe('spec_refused');
    expect(error.details).toEqual([
      { code: 'fetch_failed', path: 'url', message: 'the spec URL answered 404' },
    ]);
    expect(await count(h, 'integrations', 'Missing')).toBe(0);
    // A failed fetch frees its slot: the next ones still run.
    for (const name of ['After1', 'After2', 'After3'])
      expect((await putUrl(name, 'https://specs.example.com/pets.json')).statusCode).toBe(201);
  });

  it.each([
    ['http://specs.example.com/pets.json'],
    ['https://user:pass@specs.example.com/pets.json'],
    ['file:///etc/passwd'],
    ['not a url'],
  ])('REQ-493: %s is refused before anything is fetched', async (url) => {
    const before = fetched.length;
    const res = await putUrl('Bad', url);
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
    expect(fetched).toHaveLength(before);
  });

  it('REQ-493: a URL over 2,048 characters, as sent or once normalised, is refused before anything is fetched', async () => {
    const before = fetched.length;
    const long = await putUrl('Long', `https://specs.example.com/${'a'.repeat(2_048)}`);
    expect(long.statusCode).toBe(400);
    // 1,514 characters as sent; percent-encoding makes the stored form about 9,000.
    const expands = await putUrl('Wide', `https://specs.example.com/${'\u00e9'.repeat(1_500)}`);
    expect(expands.statusCode, expands.body).toBe(400);
    expect(errorOf(expands.body).message).toContain('once normalised');
    expect(fetched).toHaveLength(before);
  });

  it('REQ-493: fetched text the importer refuses names url as the path', async () => {
    bodies.set('https://specs.example.com/page.html', '<html>not a spec</html>');
    const res = await putUrl('Html', 'https://specs.example.com/page.html');
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body).details?.[0]).toMatchObject({ path: 'url' });
  });

  it('REQ-493: a body with both spec and url is refused', async () => {
    const res = await h.app.inject({
      method: 'PUT',
      url: '/integrations/Both',
      headers: JSON_AUTH,
      payload: JSON.stringify({ spec: PETS_JSON, url: 'https://specs.example.com/pets.json' }),
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).message).toContain('exactly one of spec');
  });

  it('REQ-493: past two fetches at once a URL import answers 429 with Retry-After', async () => {
    const releases: (() => void)[] = [];
    const slow: SpecFetcher = (url) =>
      url.endsWith('/fail.json')
        ? Promise.reject(new Error('the fetcher failed'))
        : new Promise((resolve) => {
            releases.push(() => {
              resolve({ ok: true, text: PETS_JSON });
            });
          });
    const busy = await startApi({ env: ENV, specFetcher: slow });
    try {
      const send = (name: string, url = 'https://specs.example.com/pets.json') =>
        busy.app.inject({
          method: 'PUT',
          url: `/integrations/${name}`,
          headers: JSON_AUTH,
          payload: JSON.stringify({ url }),
        });
      // Two fetches that throw first: if either kept its slot, B below could not start.
      for (const name of ['F1', 'F2'])
        expect((await send(name, 'https://specs.example.com/fail.json')).statusCode).toBe(500);
      const first = send('A');
      const second = send('B');
      for (let i = 0; i < 100 && releases.length < 2; i += 1)
        await new Promise((r) => setTimeout(r, 10));
      const third = await send('C');
      expect(third.statusCode).toBe(429);
      expect(third.headers['retry-after']).toBe('5');
      // One at a time: the import thread after the fetch takes a single slot (D-1297).
      releases[0]?.();
      expect((await first).statusCode).toBe(201);
      releases[1]?.();
      expect((await second).statusCode).toBe(201);
      // Both slots are free again, so a fourth fetch starts.
      const fourth = send('D');
      for (let i = 0; i < 100 && releases.length < 3; i += 1)
        await new Promise((r) => setTimeout(r, 10));
      releases[2]?.();
      expect((await fourth).statusCode).toBe(201);
    } finally {
      await busy.close();
    }
  });

  it('REQ-493: the api fetches through the SSRF guard by default, so a loopback URL is refused', async () => {
    const guarded = await startApi({ env: ENV });
    try {
      const res = await guarded.app.inject({
        method: 'PUT',
        url: '/integrations/Local',
        headers: JSON_AUTH,
        payload: JSON.stringify({ url: 'https://127.0.0.1:9/spec.json' }),
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(errorOf(res.body).details?.[0]?.code).toBe('destination_blocked');
    } finally {
      await guarded.close();
    }
  });
});
