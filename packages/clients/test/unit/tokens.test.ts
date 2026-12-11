import { describe, expect, it } from 'vitest';
import { newToken, newWebhookSecret, pkceChallenge } from '../../src/secrets/tokens.js';

describe('token helpers', () => {
  it('REQ-790: newToken is 32 random bytes as 43 base64url characters by default', () => {
    expect(newToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(newToken());
  });

  it('REQ-790: newToken takes a byte count and a prefix', () => {
    expect(newToken(24)).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newToken(32, 'rly_inv_')).toMatch(/^rly_inv_[A-Za-z0-9_-]{43}$/);
  });

  it('REQ-790: newWebhookSecret is whsec_ plus 24 bytes', () => {
    expect(newWebhookSecret()).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
  });

  it('REQ-790: pkceChallenge matches the RFC 7636 appendix B vector', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});
