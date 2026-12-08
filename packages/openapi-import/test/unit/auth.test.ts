import { describe, expect, it } from 'vitest';
import {
  importOpenApi,
  OPENAPI_IMPORT_LIMITS,
  type ImportedSpec,
  type ImportResult,
} from '../../src/index.js';

function imported(result: ImportResult): ImportedSpec {
  if (!result.ok) throw new Error(`refused: ${result.code} ${result.message}`);
  return result.spec;
}

const ok = { '200': { description: 'ok' } };

function spec(extra: Record<string, unknown>): string {
  return JSON.stringify({ openapi: '3.0.3', info: { title: 'T', version: '1' }, ...extra });
}

function schemesOf(securitySchemes: Record<string, unknown>): ImportedSpec['auth_schemes'] {
  return imported(
    importOpenApi(
      spec({ paths: { '/a': { get: { responses: ok } } }, components: { securitySchemes } }),
    ),
  ).auth_schemes;
}

describe('operation tags and auth', () => {
  it('REQ-494: keeps each operation tags in order, folded, deduped and capped', () => {
    const tags = [
      '  Refunds ',
      'refunds',
      'Refunds',
      'Charge   and\tpay',
      'x'.repeat(61),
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
    expect(a?.tags.slice(0, 4)).toEqual(['Refunds', 'refunds', 'Charge and pay', 'x'.repeat(60)]);
    expect(a?.tags).toHaveLength(20);
    expect(b?.tags).toEqual([]);
    expect(c?.tags).toEqual([]);
  });

  it('REQ-494: maps security schemes to the connection types that can carry them, in spec order', () => {
    const schemes = schemesOf({
      token: { type: 'http', scheme: 'Bearer', bearerFormat: 'JWT' },
      user: { type: 'http', scheme: 'basic' },
      key: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      oauth: {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: 'https://auth.example.com/cc/token',
            scopes: { 'refunds:write': 'make refunds', 'charges:read': 'read' },
          },
          authorizationCode: {
            authorizationUrl: 'https://auth.example.com/authorize',
            tokenUrl: 'https://auth.example.com/code/token',
            scopes: { 'charges:read': 'read', profile: '' },
          },
          implicit: { authorizationUrl: 'https://auth.example.com/authorize', scopes: {} },
        },
      },
      unknownType: { type: 'magic' },
      broken: 'nope',
    });
    expect(Object.keys(schemes)).toEqual(['token', 'user', 'key', 'oauth']);
    expect(schemes).toEqual({
      token: { kind: 'bearer', connection_types: ['bearer'] },
      user: { kind: 'basic', connection_types: ['basic'] },
      key: { kind: 'api_key', connection_types: ['api_key'], header: 'x-api-key' },
      oauth: {
        kind: 'oauth2',
        connection_types: ['oauth2_client_credentials', 'oauth2_authorization_code'],
        client_credentials: { token_url: 'https://auth.example.com/cc/token' },
        authorization_code: {
          token_url: 'https://auth.example.com/code/token',
          authorization_url: 'https://auth.example.com/authorize',
        },
        scopes: ['refunds:write', 'charges:read', 'profile'],
      },
    });
  });

  it('REQ-494: names why a scheme no connection type can carry is unsupported', () => {
    const reasons = Object.fromEntries(
      Object.entries(
        schemesOf({
          queryKey: { type: 'apiKey', in: 'query', name: 'api_key' },
          cookieKey: { type: 'apiKey', in: 'cookie', name: 'sid' },
          nowhere: { type: 'apiKey', name: 'x' },
          badHeader: { type: 'apiKey', in: 'header', name: 'X-Key\r\nInjected: 1' },
          reserved: { type: 'apiKey', in: 'header', name: 'Idempotency-Key' },
          digest: { type: 'http', scheme: 'digest' },
          hoba: { type: 'http', scheme: 'HOBA' },
          oidc: { type: 'openIdConnect', openIdConnectUrl: 'https://id.example.com/.well-known' },
          mtls: { type: 'mutualTLS' },
          implicitOnly: {
            type: 'oauth2',
            flows: {
              implicit: { authorizationUrl: 'https://a.example.com/auth', scopes: {} },
              password: { tokenUrl: 'https://a.example.com/token', scopes: {} },
            },
          },
        }),
      ).map(([name, s]) => [name, s.kind === 'unsupported' ? s.reason : s.kind]),
    );
    expect(reasons).toEqual({
      queryKey: 'an API key in the query',
      cookieKey: 'an API key in the cookie',
      nowhere: 'an API key with no valid location',
      badHeader: 'an API key header name that is not a valid header',
      reserved: 'an API key in a header Relay sets itself',
      digest: 'HTTP digest',
      hoba: 'an HTTP scheme other than bearer or basic',
      oidc: 'OpenID Connect discovery',
      mtls: 'mutual TLS',
      implicitOnly: 'OAuth2 without a client-credentials or authorization-code flow',
    });
  });

  it('REQ-494: keeps only OAuth2 URLs and scopes a connection would accept', () => {
    const schemes = schemesOf({
      bad: {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: 'http://169.254.169.254/token',
            scopes: Object.fromEntries([
              ['x'.repeat(201), ''],
              ['has space', ''],
              ['quote"', ''],
              ['naïve', ''],
              ...Array.from({ length: 150 }, (_, i): [string, string] => [`scope${String(i)}`, '']),
            ]),
          },
          authorizationCode: {
            authorizationUrl: 'https://user:pw@auth.example.com/authorize',
            tokenUrl: 'https://auth.example.com/token?tenant=1',
            scopes: {},
          },
        },
      },
      grown: {
        type: 'oauth2',
        flows: {
          // Percent-encoding grows this past 2,048 characters, so it is dropped.
          clientCredentials: {
            tokenUrl: `https://auth.example.com/${'令'.repeat(2000)}`,
            scopes: {},
          },
          authorizationCode: {
            authorizationUrl: 'http://auth.example.com/a',
            tokenUrl: 'https://auth.example.com/t#f',
            scopes: {},
          },
        },
      },
    });
    for (const name of ['bad', 'grown']) {
      expect(schemes[name]).toMatchObject({ client_credentials: {}, authorization_code: {} });
      const s = schemes[name];
      if (s?.kind !== 'oauth2') throw new Error('not oauth2');
      expect(s.client_credentials).toEqual({});
      expect(s.authorization_code).toEqual({});
    }
    const bad = schemes['bad'];
    const scopes = bad?.kind === 'oauth2' ? bad.scopes : [];
    expect(scopes).toHaveLength(100);
    expect(scopes[0]).toBe('scope0');
  });

  it('REQ-494: caps schemes at 50 in spec order and leaves out names too long or unstorable', () => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`s${String(i)}`, { type: 'http', scheme: 'bearer' }]),
    );
    const capped = schemesOf({ ['n'.repeat(101)]: { type: 'http', scheme: 'bearer' }, ...many });
    expect(Object.keys(capped)).toEqual(Array.from({ length: 50 }, (_, i) => `s${String(i)}`));

    const text = spec({
      paths: { '/a': { get: { tags: ['ok', 'LONE', 'NUL'], responses: ok } } },
      components: {
        securitySchemes: {
          PROTO: { type: 'http', scheme: 'bearer' },
          LONE: { type: 'http', scheme: 'basic' },
        },
      },
    })
      .replace('"PROTO"', '"__proto__"')
      .replaceAll('"LONE"', '"k\\udc00"')
      .replace('"NUL"', '"a\\u0000b"');
    const s = imported(importOpenApi(text));
    expect(Object.getPrototypeOf(s.auth_schemes)).toBe(Object.prototype);
    expect(Object.keys(s.auth_schemes)).toEqual(['__proto__']);
    expect(s.operations[0]?.tags).toEqual(['ok']);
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
            '/unmet': { get: { operationId: 'unmet', security: [{ ghost: [] }], responses: ok } },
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
    expect(auth).toEqual({
      byDefault: [['token']],
      either: [['token'], ['key', 'user']],
      open: [],
      optional: [[], ['token']],
      unmet: null,
    });
    expect(s.warnings).toContain('GET /unmet needs auth no supported scheme can carry');
  });

  it('REQ-494: reads at most 100 requirements and keeps 20 alternatives of at most 5 schemes', () => {
    const names = Array.from({ length: 6 }, (_, i) => `k${String(i)}`);
    const securitySchemes = Object.fromEntries(
      names.map((n) => [n, { type: 'http', scheme: 'bearer' }]),
    );
    const six = Object.fromEntries(names.map((n) => [n, []]));
    const five = Object.fromEntries(names.slice(0, 5).map((n) => [n, []]));
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/wide': { get: { operationId: 'wide', security: [six, five], responses: ok } },
            '/many': {
              get: {
                operationId: 'many',
                // 30 distinct alternatives: repeats would collapse to one.
                security: [
                  ...names.map((n) => ({ [n]: [] })),
                  ...names.flatMap((a, i) => names.slice(i + 1).map((b) => ({ [a]: [], [b]: [] }))),
                  ...names.slice(1).map((n) => ({ k0: [], [n]: [], k5: [] })),
                ].slice(0, 30),
                responses: ok,
              },
            },
            '/late': {
              get: {
                operationId: 'late',
                security: [...Array.from({ length: 100 }, () => ({ ghost: [] })), { k0: [] }],
                responses: ok,
              },
            },
          },
          components: { securitySchemes },
        }),
      ),
    );
    const auth = Object.fromEntries(s.operations.map((o) => [o.id, o.security]));
    expect(auth['wide']).toEqual([names.slice(0, 5)]);
    expect(auth['many']).toHaveLength(20);
    expect(auth['late']).toBeNull();
  });

  it('REQ-494: counts security toward the output cap and stays fast on a long spec-wide list', () => {
    const schemeNames = Array.from({ length: 9 }, (_, i) => `${'s'.repeat(95)}${String(i)}`);
    const securitySchemes = Object.fromEntries(
      schemeNames.map((n) => [n, { type: 'http', scheme: 'bearer' }]),
    );
    // 20 distinct alternatives of 5 names each, since repeats would collapse to one.
    const fives: Record<string, never[]>[] = [];
    for (let mask = 0; mask < 1 << schemeNames.length && fives.length < 20; mask += 1) {
      const chosen = schemeNames.filter((_, i) => (mask & (1 << i)) !== 0);
      if (chosen.length === 5) fives.push(Object.fromEntries(chosen.map((n) => [n, []])));
    }
    const paths = Object.fromEntries(
      Array.from({ length: OPENAPI_IMPORT_LIMITS.maxOperations }, (_, i) => [
        `/p${String(i)}`,
        { get: { responses: {} } },
      ]),
    );
    // 20 alternatives of 5 long names on 2,000 operations come to about 20 MB of output. Pad each
    // step's output so the steps alone stay half the security list under the cap, and it tips them over.
    const securityBytes = OPENAPI_IMPORT_LIMITS.maxOperations * 20 * 5 * 100;
    const padPerStep = Math.ceil(
      (OPENAPI_IMPORT_LIMITS.maxOutputBytes - securityBytes / 2) /
        OPENAPI_IMPORT_LIMITS.maxOperations,
    );
    const padded = Object.fromEntries(
      Object.keys(paths).map((p) => [
        p,
        {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'string',
                      // The step's output schema and its run-time check each carry the enum.
                      enum: Array.from(
                        { length: 50 },
                        (_, v) => `${String(v)}${'x'.repeat(Math.floor(padPerStep / 100))}`,
                      ),
                    },
                  },
                },
              },
            },
          },
        },
      ]),
    );
    const alone = importOpenApi(spec({ paths: padded, components: { securitySchemes } }));
    expect(alone.ok ? 'ok' : alone.code).toBe('ok');
    const wide = importOpenApi(
      spec({
        security: fives,
        paths: padded,
        components: { securitySchemes },
      }),
    );
    expect(wide.ok ? 'ok' : wide.code).toBe('output_too_large');

    // Against the same bytes in an extension the importer never reads, so a slow machine slows
    // both. This guards against cost that grows with operations times list length, not a few ms.
    const list = Array.from({ length: 300_000 }, () => ({ ghost: [] }));
    const time = (text: string) => {
      const started = performance.now();
      const result = importOpenApi(text);
      return { ms: performance.now() - started, ok: result.ok };
    };
    const baseline = time(spec({ 'x-pad': list, paths }));
    const long = time(spec({ security: list, paths }));
    expect(long.ok).toBe(true);
    expect(long.ms).toBeLessThan(baseline.ms * 3 + 250);
  });

  it('REQ-494: reads tags from the first 100 entries only', () => {
    const tags = [...Array.from({ length: 100 }, () => 7), 'late'];
    const s = imported(
      importOpenApi(spec({ paths: { '/a': { get: { operationId: 'a', tags, responses: ok } } } })),
    );
    expect(s.operations[0]?.tags).toEqual([]);
  });

  it('REQ-494: counts the auth schemes toward the output cap', () => {
    // Fifty schemes of 100-character names and 100 long scopes each come to about 1 MB.
    const scopes = Object.fromEntries(
      Array.from({ length: 100 }, (_, i): [string, string] => [`${'p'.repeat(5)}${String(i)}`, '']),
    );
    const securitySchemes = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        `${'n'.repeat(97)}${String(i).padStart(3, '0')}`,
        { type: 'oauth2', flows: { clientCredentials: { scopes } } },
      ]),
    );
    const schemesBytes = imported(
      importOpenApi(
        spec({ paths: { '/a': { get: { responses: ok } } }, components: { securitySchemes } }),
      ),
    ).auth_schemes;
    const bytes = Buffer.byteLength(JSON.stringify(schemesBytes));
    expect(bytes).toBeGreaterThan(40_000);
    // A step whose output alone sits just under the cap: with the schemes, it's over.
    const enumBytes = OPENAPI_IMPORT_LIMITS.maxOutputBytes - Math.floor(bytes / 2);
    const output = {
      '200': {
        description: 'ok',
        content: {
          'application/json': {
            schema: { type: 'string', enum: ['e'.repeat(Math.floor(enumBytes / 2) - 200)] },
          },
        },
      },
    };
    const alone = importOpenApi(spec({ paths: { '/a': { get: { responses: output } } } }));
    expect(alone.ok ? 'ok' : alone.code).toBe('ok');
    const both = importOpenApi(
      spec({ paths: { '/a': { get: { responses: output } } }, components: { securitySchemes } }),
    );
    expect(both.ok ? 'ok' : both.code).toBe('output_too_large');
  });

  it('REQ-494: leaves out a scheme name with a NUL and refuses every header Relay sets itself', () => {
    const text = spec({
      paths: { '/a': { get: { responses: ok } } },
      components: { securitySchemes: { NUL: { type: 'http', scheme: 'bearer' } } },
    }).replace('"NUL"', '"a\\u0000b"');
    expect(Object.keys(imported(importOpenApi(text)).auth_schemes)).toEqual([]);
    const reserved = schemesOf(
      Object.fromEntries(
        ['Host', 'Content-Length', 'Content-Type', 'Transfer-Encoding'].map((h) => [
          h,
          { type: 'apiKey', in: 'header', name: h },
        ]),
      ),
    );
    for (const s of Object.values(reserved)) {
      expect(s).toEqual({
        kind: 'unsupported',
        connection_types: [],
        reason: 'an API key in a header Relay sets itself',
      });
    }
    expect(Object.keys(reserved)).toHaveLength(4);
  });

  it('REQ-494: leaves out an OAuth2 URL with a control character or a lone surrogate instead of rewriting it', () => {
    const text = spec({
      paths: { '/a': { get: { responses: ok } } },
      components: {
        securitySchemes: {
          o: {
            type: 'oauth2',
            flows: {
              clientCredentials: { tokenUrl: 'https://a.example.com/NUL', scopes: {} },
              authorizationCode: {
                tokenUrl: 'https://a.example.com/LONE',
                authorizationUrl: 'https://a.example.com/ok',
                scopes: {},
              },
            },
          },
          n: {
            type: 'oauth2',
            flows: {
              // The parser drops the newline and would suggest https://a.example.com/token.
              clientCredentials: { tokenUrl: 'https://a.example.com/to\nken', scopes: {} },
            },
          },
        },
      },
    })
      .replace('/NUL', '/t\\u0000x')
      .replace('/LONE', '/t\\udc00x');
    const o = imported(importOpenApi(text)).auth_schemes['o'];
    expect(o).toMatchObject({
      client_credentials: {},
      authorization_code: { authorization_url: 'https://a.example.com/ok' },
    });
    if (o?.kind !== 'oauth2') throw new Error('not oauth2');
    expect(o.client_credentials).toEqual({});
    expect(o.authorization_code).toEqual({ authorization_url: 'https://a.example.com/ok' });
    const n = imported(importOpenApi(text)).auth_schemes['n'];
    expect(n?.kind === 'oauth2' ? n.client_credentials : null).toEqual({});
  });

  it('REQ-494: suggests only as many scopes as fit one 1,000-character connection scope', () => {
    const scopes = Object.fromEntries(
      Array.from({ length: 100 }, (_, i): [string, string] => [
        `${String(i).padStart(2, '0')}${'s'.repeat(98)}`,
        '',
      ]),
    );
    const more = Object.fromEntries(
      Object.keys(scopes).map((k): [string, string] => [`b${k}`, '']),
    );
    // Two flows share one budget: the second flow's scopes are all new, yet only some fit.
    const s = schemesOf({
      o: {
        type: 'oauth2',
        flows: {
          clientCredentials: { scopes: Object.fromEntries(Object.entries(scopes).slice(0, 5)) },
          authorizationCode: { scopes: more },
        },
      },
    })['o'];
    const kept = s?.kind === 'oauth2' ? s.scopes : [];
    // Five of 100 characters from the first flow, then four of 101 from the second: 913 with
    // spaces; a tenth would pass 1,000.
    expect(kept).toHaveLength(9);
    expect(kept.slice(5).every((k) => k.startsWith('b'))).toBe(true);
    expect(kept.join(' ').length).toBeLessThanOrEqual(1000);
    expect(new Set(kept).size).toBe(kept.length);
  });

  it('REQ-494: drops repeated alternatives and counts an unsupported scheme as unmet', () => {
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/twice': {
              get: {
                operationId: 'twice',
                security: [{ a: [], b: [] }, { b: [], a: [] }, { a: [] }, { a: [] }],
                responses: ok,
              },
            },
            '/digest': { get: { operationId: 'digest', security: [{ d: [] }], responses: ok } },
            '/either': {
              get: { operationId: 'either', security: [{ d: [] }, { a: [] }], responses: ok },
            },
          },
          components: {
            securitySchemes: {
              a: { type: 'http', scheme: 'bearer' },
              b: { type: 'apiKey', in: 'header', name: 'X-Key' },
              d: { type: 'http', scheme: 'digest' },
            },
          },
        }),
      ),
    );
    const auth = Object.fromEntries(s.operations.map((o) => [o.id, o.security]));
    expect(auth).toEqual({ twice: [['a', 'b'], ['a']], digest: null, either: [['a']] });
  });

  it('REQ-494: warns once per spec about operations no scheme can carry, leaving room for others', () => {
    const paths = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [
        `/p${String(i)}`,
        { get: { operationId: `p${String(i)}`, security: [{ d: [] }], responses: ok } },
      ]),
    );
    const s = imported(
      importOpenApi(
        spec({ paths, components: { securitySchemes: { d: { type: 'http', scheme: 'digest' } } } }),
      ),
    );
    expect(s.operations.every((o) => o.security === null)).toBe(true);
    expect(s.warnings).toEqual([
      'GET /p0 and 149 other operations need auth no supported scheme can carry',
    ]);
    expect(OPENAPI_IMPORT_LIMITS.maxWarnings).toBe(100);
  });

  it('REQ-494: keeps the auth summary even when schema warnings fill every other slot', () => {
    const paths: Record<string, unknown> = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `/f${String(i)}`,
        {
          get: {
            operationId: `f${String(i)}`,
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': { schema: { type: 'string', format: `fmt${String(i)}` } },
                },
              },
            },
          },
        },
      ]),
    );
    paths['/locked'] = { get: { operationId: 'locked', security: [{ d: [] }], responses: ok } };
    const s = imported(
      importOpenApi(
        spec({ paths, components: { securitySchemes: { d: { type: 'http', scheme: 'digest' } } } }),
      ),
    );
    expect(s.warnings).toHaveLength(OPENAPI_IMPORT_LIMITS.maxWarnings);
    expect(s.warnings.at(-1)).toBe('GET /locked needs auth no supported scheme can carry');
  });
});
