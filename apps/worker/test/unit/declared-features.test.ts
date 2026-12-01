import { describe, expect, it } from 'vitest';
import { declaredFeatures } from '../../src/compose.js';

describe('declared features (REQ-223b, REQ-623)', () => {
  it('REQ-623: a worker declares ext_nodes exactly when it loaded the extension catalog', () => {
    const off = { secrets: false, enforceLimits: false, extension: false };
    expect(declaredFeatures(off)).not.toContain('ext_nodes');
    expect(declaredFeatures({ ...off, extension: true })).toContain('ext_nodes');
    expect(declaredFeatures({ ...off, secrets: true, extension: true })).toEqual([
      'secret_refs',
      'priority_credit',
      'ext_nodes',
    ]);
  });

  it('REQ-623, REQ-234, REQ-265: every configured feature is declared together', () => {
    expect(declaredFeatures({ secrets: true, enforceLimits: true, extension: true })).toEqual([
      'secret_refs',
      'enforced_limits',
      'priority_credit',
      'ext_nodes',
    ]);
  });
});
