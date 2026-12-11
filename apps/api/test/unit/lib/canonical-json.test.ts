import { describe, expect, it } from 'vitest';
import { canonicalJson, requestDigest, triggerDigests } from '../../../src/lib/canonical-json.js';

describe('canonical JSON', () => {
  it('REQ-229: key order never changes the digest, while any value change does', () => {
    expect(canonicalJson({ b: [1, { d: 2, c: 'x' }], a: null })).toBe(
      '{"a":null,"b":[1,{"c":"x","d":2}]}',
    );
    expect(requestDigest({ a: 1, b: { c: 2, d: 3 } })).toEqual(
      requestDigest({ b: { d: 3, c: 2 }, a: 1 }),
    );
    expect(requestDigest({ a: 1 })).not.toEqual(requestDigest({ a: '1' }));
    expect(requestDigest({ a: [1, 2] })).not.toEqual(requestDigest({ a: [2, 1] }));
    expect(requestDigest({})).toHaveLength(32);
  });

  it('REQ-384: a tenant request’s digest is separated from every untenanted body’s', () => {
    const input = { order: 1 };
    expect(triggerDigests(input, null)).toEqual([requestDigest(input)]);
    const [current, legacy] = triggerDigests(input, 'acme');
    expect(current).not.toEqual(requestDigest({ input, tenant: 'acme' }));
    expect(current).toHaveLength(32);
    // The form stored before the separator, still read for claims inside the window.
    expect(legacy).toEqual(requestDigest({ input, tenant: 'acme' }));
  });
});
