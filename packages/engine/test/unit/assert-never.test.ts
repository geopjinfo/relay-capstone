import { describe, expect, it } from 'vitest';
import { assertNever } from '../../src/assert-never.js';

describe('assertNever', () => {
  it('throws naming the value that slipped past the types', () => {
    // Method parameters are bivariant, which lets a test hand it a value without a cast.
    const loose: { call(value: unknown): never } = { call: assertNever };
    expect(() => loose.call('surprise')).toThrow('unhandled variant: "surprise"');
  });
});
