import { describe, expect, it } from 'vitest';
import { PRODUCTION_OPERATIONS } from '../leak/openapi-doc.js';
import { inlineRefs, shareComponents } from '../support/shared-components.js';

const codes = { type: 'string', enum: ['not_found', 'internal_error'] };
const errorBody = {
  type: 'object',
  properties: {
    error: { type: 'object', properties: { code: codes, message: { type: 'string' } } },
  },
};
/** An object schema of more than 200 bytes, told apart by its one property's name. */
const big = (tag: string): Record<string, unknown> => ({
  type: 'object',
  properties: { [tag]: { type: 'string', description: `${tag} ${'x'.repeat(200)}` } },
});
const json = (schema: unknown): unknown => ({ content: { 'application/json': { schema } } });
const op = (body: unknown, ok: unknown): Record<string, unknown> => ({
  requestBody: json(body),
  responses: { '200': { description: 'ok', ...rec(json(ok)) }, '404': json(errorBody) },
});
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const schemasOf = (doc: unknown): Record<string, unknown> =>
  rec(rec(rec(doc)['components'])['schemas']);

const before = {
  openapi: '3.1.0',
  paths: {
    '/b': { post: op(big('body'), { type: 'string' }) },
    '/c': { put: op(big('body'), big('reply')), get: op({ type: 'string' }, big('reply')) },
  },
};

describe('shared components', () => {
  it('REQ-085: moves the error body, its code enum and each repeated large schema into sorted components', () => {
    const shared = shareComponents(before);
    const schemas = schemasOf(shared);
    const names = Object.keys(schemas);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(['ApiError', 'ApiErrorCode']));
    // big('body') and big('reply') are each used twice; the small string stays inline.
    expect(names).toHaveLength(4);
    expect(JSON.stringify(schemas['ApiError'])).toContain('#/components/schemas/ApiErrorCode');
    expect(JSON.stringify(rec(shared)['paths'])).not.toContain('xxx');
    expect(JSON.stringify(Object.values(schemas))).not.toContain(
      '"$ref":"#/components/schemas/Shared',
    );
    expect(inlineRefs(shared, rec(shared)['paths'])).toEqual(before.paths);
  });

  it('REQ-085: adding a route renames no component', () => {
    const grown = {
      ...before,
      paths: {
        '/a': { post: op(big('reply'), big('new')) },
        ...before.paths,
        '/d': { get: op(big('new'), {}) },
      },
    };
    const was = schemasOf(shareComponents(before));
    const now = schemasOf(shareComponents(grown));
    for (const [name, schema] of Object.entries(was)) expect(now[name], name).toEqual(schema);
    expect(Object.keys(now)).toHaveLength(Object.keys(was).length + 1);
  });

  it('REQ-085: the operations the leak suite samples carry no $ref', () => {
    for (const [op, spec] of PRODUCTION_OPERATIONS) {
      expect(JSON.stringify(spec), op).not.toContain('"$ref"');
    }
  });
});
