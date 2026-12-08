import { describe, expect, it } from 'vitest';
import { resolveProfile } from '@relay/contract';
import { secretBindingsEnabled } from '../../src/wiring.js';

function enabled(env: Record<string, string>): boolean {
  const profile = resolveProfile(env, 'api');
  if (!profile.ok) throw new Error(JSON.stringify(profile.issues));
  return secretBindingsEnabled(profile.profile, profile.flags);
}

describe('secret bindings switch', () => {
  it('REQ-384: the api and the change feed turn bindings on only in production with the store and the flag', () => {
    const on = {
      RELAY_PROFILE: 'production',
      RELAY_SECRETS: 'true',
      RELAY_SECRET_BINDINGS: 'true',
    };
    expect(enabled(on)).toBe(true);
    expect(enabled({ ...on, RELAY_SECRET_BINDINGS: 'false' })).toBe(false);
    expect(enabled({ ...on, RELAY_SECRETS: 'false' })).toBe(false);
    expect(enabled({ RELAY_PROFILE: 'graded' })).toBe(false);
  });
});
