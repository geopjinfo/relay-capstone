import { describe, expect, it } from 'vitest';
import { declaredFeatures } from '../../src/compose.js';

describe('declared engine features', () => {
  it('REQ-234: a worker declares enforced_limits only with RELAY_ENFORCE_LIMITS on', () => {
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, extension: false }),
    ).not.toContain('enforced_limits');
    expect(declaredFeatures({ secrets: false, enforceLimits: true, extension: false })).toContain(
      'enforced_limits',
    );
  });

  it('REQ-223b: secret_refs is declared only with the secret resolver built', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false, extension: false })).toContain(
      'secret_refs',
    );
    expect(
      declaredFeatures({ secrets: false, enforceLimits: false, extension: false }),
    ).not.toContain('secret_refs');
  });

  it('REQ-265: every worker declares priority_credit, since its claim honours the credit', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false, extension: false })).toEqual([
      'priority_credit',
    ]);
    expect(declaredFeatures({ secrets: true, enforceLimits: true, extension: false })).toEqual([
      'secret_refs',
      'enforced_limits',
      'priority_credit',
    ]);
  });
});
