import { describe, expect, it } from 'vitest';
import { createAjv } from '../../../src/schema/json-schema.js';

describe('createAjv', () => {
  it('compiles draft 2020-12 schemas with formats', () => {
    const validate = createAjv().compile({
      type: 'object',
      properties: { email: { type: 'string', format: 'email' }, kind: { enum: ['a', 'b'] } },
      required: ['email'],
    });
    expect(validate({ email: 'a@example.com', kind: 'a' })).toBe(true);
    expect(validate({ email: 'nope' })).toBe(false);
  });

  it('rejects an unknown keyword', () => {
    expect(() => createAjv().compile({ type: 'object', requried: ['x'] })).toThrow(
      /unknown keyword/,
    );
  });
});
