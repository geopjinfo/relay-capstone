import { describe, expect, it } from 'vitest';
// The limits aren't exported from the engine's index, so the source file is read directly.
import {
  HTTP_QUERY_MAX,
  HTTP_RESPONSE_BYTES_MAX,
  HTTP_RESPONSE_FIELDS_MAX,
  httpRequestParamProblems,
} from '../../../packages/engine/src/executors/http-request-params.js';
import {
  HTTP_EXTRA_FIELDS,
  HTTP_QUERY_MAX as CONSOLE_QUERY_MAX,
  HTTP_RESPONSE_BYTES_MAX as CONSOLE_BYTES_MAX,
  HTTP_RESPONSE_FIELDS_MAX as CONSOLE_FIELDS_MAX,
  httpParamProblems,
} from '../../../apps/console/src/builder/http-request-params.js';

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

  it('REQ-465: the console refuses what the engine refuses, with the same words', () => {
    for (const key of HTTP_EXTRA_FIELDS) {
      for (const value of VALUES) {
        const params = value === undefined ? {} : { [key]: value };
        expect(httpParamProblems(params), `${key} = ${JSON.stringify(value)}`).toEqual(
          httpRequestParamProblems(params),
        );
      }
    }
  });
});
