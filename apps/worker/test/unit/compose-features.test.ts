import { describe, expect, it } from 'vitest';
import { declaredFeatures } from '../../src/compose.js';

describe('declared engine features', () => {
  it('REQ-234: a worker declares enforced_limits only with RELAY_ENFORCE_LIMITS on', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).toEqual([]);
    expect(declaredFeatures({ secrets: false, enforceLimits: true })).toEqual(['enforced_limits']);
    expect(declaredFeatures({ secrets: true, enforceLimits: true })).toEqual([
      'secret_refs',
      'enforced_limits',
    ]);
  });

  it('REQ-223b: secret_refs is declared only with the secret resolver built', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).toEqual(['secret_refs']);
  });
});
