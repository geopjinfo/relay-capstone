import { describe, expect, it } from 'vitest';
import type { CatalogNode } from '@relay/contract';
// The limits aren't exported from the engine's index, so the source file is read directly.
import {
  HTTP_QUERY_MAX,
  HTTP_RESPONSE_BYTES_MAX,
  HTTP_REQUEST_EXTRA_PARAMS,
  HTTP_RESPONSE_FIELDS_MAX,
  httpRequestParamProblems,
} from '../../../packages/engine/src/executors/http-request-params.js';
import { formFields, parseField } from '../../../apps/console/src/builder/param-form.js';
import {
  HTTP_EXTRA_FIELDS,
  HTTP_QUERY_MAX as CONSOLE_QUERY_MAX,
  HTTP_RESPONSE_BYTES_MAX as CONSOLE_BYTES_MAX,
  HTTP_RESPONSE_FIELDS_MAX as CONSOLE_FIELDS_MAX,
  httpParamProblems,
  withHttpRequestChecks,
  withHttpRequestExtras,
} from '../../../apps/console/src/builder/http-request-params.js';

// Engine params the builder doesn't draw yet; a new engine param fails the test below until it is
// drawn or added here.
const NOT_DRAWN = ['timeout_ms', 'success_statuses'];
const DRAWN = HTTP_REQUEST_EXTRA_PARAMS.map((p) => p.name).filter((n) => !NOT_DRAWN.includes(n));

// The pack's http_request as the catalog lists it, before the builder adds the production params.
const PACK_HTTP: CatalogNode = {
  type: 'http_request',
  source: 'pack',
  description: null,
  side_effect: true,
  requires_approval: false,
  branches: [],
  params_schema: {
    type: 'object',
    properties: { method: { type: 'string', enum: ['GET', 'POST'] }, url: { type: 'string' } },
    required: ['method', 'url'],
    additionalProperties: false,
  },
  templatable: ['url'],
  output_schema: null,
  output_schema_param: null,
  ui: null,
};

const many = (n: number, value: unknown): Record<string, unknown> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${String(i)}`, value]));

const VALUES: readonly unknown[] = [
  undefined,
  null,
  'x',
  '',
  0,
  1,
  1.5,
  -1,
  10_485_760,
  10_485_761,
  Number.MAX_SAFE_INTEGER + 2,
  true,
  [],
  {},
  { a: 'x', b: 2, c: false },
  { a: null },
  { a: [1] },
  { '': 'x' },
  many(50, 'x'),
  many(51, 'x'),
  { order_id: '/data/id' },
  { order_id: '' },
  { order_id: 'data/id' },
  { order_id: '/a~0b/c~1d' },
  { order_id: '/a~2' },
  { order_id: '/a~' },
  { order_id: `/${'a'.repeat(512)}` },
  { Order: '/x' },
  { '1a': '/x' },
  { [`a${'b'.repeat(63)}`]: '/x' },
  { [`a${'b'.repeat(64)}`]: '/x' },
  { a: 1 },
  many(50, '/x'),
  many(51, '/x'),
];

describe('console http_request params parity with the engine', () => {
  it('REQ-465: the console limits are the engine limits', () => {
    expect([CONSOLE_QUERY_MAX, CONSOLE_FIELDS_MAX, CONSOLE_BYTES_MAX]).toEqual([
      HTTP_QUERY_MAX,
      HTTP_RESPONSE_FIELDS_MAX,
      HTTP_RESPONSE_BYTES_MAX,
    ]);
  });

  it('REQ-465: the builder draws every engine param but the ones it leaves out on purpose', () => {
    expect(new Set(HTTP_EXTRA_FIELDS)).toEqual(new Set(DRAWN));
  });

  it('REQ-465: the console refuses what the engine refuses, with the same words', () => {
    for (const key of DRAWN) {
      for (const value of VALUES) {
        const params = value === undefined ? {} : { [key]: value };
        expect(httpParamProblems(params), `${key} = ${JSON.stringify(value)}`).toEqual(
          httpRequestParamProblems(params),
        );
      }
    }
  });

  it('REQ-465: the size cap field and the engine agree on decimals and non-numbers', () => {
    // The field the builder draws, built the way step-form.tsx builds it, so a change to its kind
    // or check shows here (#1284).
    const entry = withHttpRequestExtras(PACK_HTTP, true);
    const cap = withHttpRequestChecks(entry, formFields(entry)).find(
      (f) => f.key === 'max_response_bytes',
    );
    if (cap === undefined) throw new Error('the builder draws no max_response_bytes field');
    for (const text of [
      '2048',
      '2048.0',
      '2e3',
      ' 2048 ',
      '1.5',
      '0.5',
      '2048.000001',
      'abc',
      '2kb',
      '1,024',
      '-1',
    ]) {
      const parsed = parseField(cap, text);
      const engine = httpRequestParamProblems({ max_response_bytes: Number(text) });
      expect(parsed.ok, text).toBe(engine.length === 0);
      if (parsed.ok) expect(parsed.value, text).toBe(Number(text));
    }
  });
});
