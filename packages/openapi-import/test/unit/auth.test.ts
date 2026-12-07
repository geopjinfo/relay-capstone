import { describe, expect, it } from 'vitest';
import { importOpenApi, type ImportedSpec, type ImportResult } from '../../src/index.js';

function imported(result: ImportResult): ImportedSpec {
  if (!result.ok) throw new Error(`refused: ${result.code} ${result.message}`);
  return result.spec;
}

const ok = { '200': { description: 'ok' } };

function spec(extra: Record<string, unknown>): string {
  return JSON.stringify({ openapi: '3.0.3', info: { title: 'T', version: '1' }, ...extra });
}

describe('operation tags and auth', () => {
  it('REQ-494: keeps each operation tags in order, trimmed, deduped and capped', () => {
    const tags = [
      '  Refunds ',
      'refunds',
      'Refunds',
      'Charges',
      7,
      '',
      ...Array.from({ length: 30 }, (_, i) => `t${String(i)}`),
    ];
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/a': { get: { operationId: 'a', tags, responses: ok } },
            '/b': { get: { operationId: 'b', responses: ok } },
            '/c': { get: { operationId: 'c', tags: 'Refunds', responses: ok } },
          },
        }),
      ),
    );
    const [a, b, c] = s.operations;
    expect(a?.tags.slice(0, 3)).toEqual(['Refunds', 'refunds', 'Charges']);
    expect(a?.tags).toHaveLength(20);
    expect(b?.tags).toEqual([]);
    expect(c?.tags).toEqual([]);
  });

  it('REQ-494: maps security schemes to the connection types that can carry them', () => {
    const s = imported(
      importOpenApi(
        spec({
          paths: { '/a': { get: { responses: ok } } },
          components: {
            securitySchemes: {
              token: { type: 'http', scheme: 'Bearer', bearerFormat: 'JWT' },
              user: { type: 'http', scheme: 'basic' },
              key: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
              queryKey: { type: 'apiKey', in: 'query', name: 'api_key' },
              digest: { type: 'http', scheme: 'digest' },
              oidc: {
                type: 'openIdConnect',
                openIdConnectUrl: 'https://id.example.com/.well-known',
              },
              oauth: {
                type: 'oauth2',
                flows: {
                  clientCredentials: {
                    tokenUrl: 'https://auth.example.com/token',
                    scopes: { 'refunds:write': 'make refunds', 'charges:read': 'read' },
                  },
                  authorizationCode: {
                    authorizationUrl: 'https://auth.example.com/authorize',
                    tokenUrl: 'https://auth.example.com/token',
                    scopes: {},
                  },
                  implicit: { authorizationUrl: 'https://auth.example.com/authorize', scopes: {} },
                },
              },
              broken: 'nope',
            },
          },
        }),
      ),
    );
    expect(s.auth_schemes).toEqual({
      token: { kind: 'bearer', connection_types: ['bearer'] },
      user: { kind: 'basic', connection_types: ['basic'] },
      key: { kind: 'api_key', connection_types: ['api_key'], header: 'x-api-key' },
      queryKey: { kind: 'unsupported', connection_types: [], reason: 'an API key in the query' },
      digest: { kind: 'unsupported', connection_types: [], reason: 'HTTP digest' },
      oidc: { kind: 'unsupported', connection_types: [], reason: 'OpenID Connect discovery' },
      oauth: {
        kind: 'oauth2',
        connection_types: ['oauth2_client_credentials', 'oauth2_authorization_code'],
        token_url: 'https://auth.example.com/token',
        authorization_url: 'https://auth.example.com/authorize',
        scopes: ['refunds:write', 'charges:read'],
      },
    });
  });

  it('REQ-494: an operation lists its security alternatives, its own replacing the spec default', () => {
    const s = imported(
      importOpenApi(
        spec({
          security: [{ token: [] }],
          paths: {
            '/default': { get: { operationId: 'byDefault', responses: ok } },
            '/either': {
              get: {
                operationId: 'either',
                security: [{ token: [] }, { key: [], user: [] }, { ghost: [] }],
                responses: ok,
              },
            },
            '/public': { get: { operationId: 'open', security: [], responses: ok } },
            '/optional': {
              get: { operationId: 'optional', security: [{}, { token: [] }], responses: ok },
            },
          },
          components: {
            securitySchemes: {
              token: { type: 'http', scheme: 'bearer' },
              key: { type: 'apiKey', in: 'header', name: 'X-Key' },
              user: { type: 'http', scheme: 'basic' },
            },
          },
        }),
      ),
    );
    const auth = Object.fromEntries(s.operations.map((o) => [o.id, o.security]));
    // An alternative that names an undeclared scheme can't be met, so it is left out.
    expect(auth).toEqual({
      byDefault: [['token']],
      either: [['token'], ['key', 'user']],
      open: [],
      optional: [[], ['token']],
    });
  });

  it('REQ-494: scheme text is untrusted: URLs must be https, strings are capped, and counts are bounded', () => {
    const schemes = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`s${String(i)}`, { type: 'http', scheme: 'bearer' }]),
    );
    const s = imported(
      importOpenApi(
        spec({
          paths: { '/a': { get: { responses: ok } } },
          components: {
            securitySchemes: {
              ...schemes,
            },
          },
        }),
      ),
    );
    expect(Object.keys(s.auth_schemes)).toHaveLength(50);
    const all = imported(
      importOpenApi(
        spec({
          paths: { '/a': { get: { responses: ok } } },
          components: {
            securitySchemes: {
              bad: {
                type: 'oauth2',
                flows: {
                  clientCredentials: {
                    tokenUrl: 'http://169.254.169.254/token',
                    scopes: Object.fromEntries([
                      ['x'.repeat(201), ''],
                      ...Array.from({ length: 150 }, (_, i): [string, string] => [
                        `scope${String(i)}`,
                        '',
                      ]),
                    ]),
                  },
                },
              },
              header: { type: 'apiKey', in: 'header', name: 'X-Key\r\nInjected: 1' },
            },
          },
        }),
      ),
    ).auth_schemes;
    expect(all['bad']).toMatchObject({
      kind: 'oauth2',
      connection_types: ['oauth2_client_credentials'],
    });
    expect(all['bad']).not.toHaveProperty('token_url');
    const bad = all['bad'];
    const scopes = bad?.kind === 'oauth2' ? bad.scopes : [];
    expect(scopes).toHaveLength(100);
    expect(scopes[0]).toBe('scope0');
    expect(all['header']).toEqual({
      kind: 'unsupported',
      connection_types: [],
      reason: 'an API key header name that is not a valid header',
    });

    const proto = imported(
      importOpenApi(
        spec({
          paths: { '/a': { get: { responses: ok } } },
          components: { securitySchemes: { PROTO: { type: 'http', scheme: 'bearer' } } },
        }).replace('"PROTO"', '"__proto__"'),
      ),
    ).auth_schemes;
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
    expect(Object.keys(proto)).toEqual(['__proto__']);
  });
});
