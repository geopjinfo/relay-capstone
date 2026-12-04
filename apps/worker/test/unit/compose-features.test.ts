import { describe, expect, it } from 'vitest';
import { declaredFeatures } from '../../src/compose.js';

describe('declared engine features', () => {
  it('REQ-581: production workers declare recovery independently of API admission', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false, recovery: true })).toContain(
      'failed_run_recovery',
    );
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'failed_run_recovery',
    );
  });

  it('REQ-234: a worker declares enforced_limits only with RELAY_ENFORCE_LIMITS on', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain(
      'enforced_limits',
    );
    expect(declaredFeatures({ secrets: false, enforceLimits: true })).toContain('enforced_limits');
  });

  it('REQ-223b: secret_refs is declared only with the secret resolver built', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: false })).toContain('secret_refs');
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).not.toContain('secret_refs');
  });

  it('REQ-265: every worker declares priority_credit, since its claim honours the credit', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).toEqual([
      'priority_credit',
      'failure_routing',
    ]);
    expect(declaredFeatures({ secrets: true, enforceLimits: true })).toEqual([
      'secret_refs',
      'enforced_limits',
      'priority_credit',
      'failure_routing',
    ]);
  });

  it('REQ-238: every worker declares failure_routing', () => {
    expect(declaredFeatures({ secrets: false, enforceLimits: false })).toContain('failure_routing');
  });
});
