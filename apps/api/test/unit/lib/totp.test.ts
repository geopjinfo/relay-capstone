import { describe, expect, it } from 'vitest';
import {
  base32Encode,
  generateTotpSecret,
  otpauthUri,
  TOTP_STEP_SECONDS,
  totpAt,
  verifyTotp,
} from '../../../src/lib/totp.js';

// RFC 6238 appendix B: the SHA-1 seed is the ASCII "12345678901234567890" (20 bytes).
const SEED = Buffer.from('12345678901234567890', 'ascii');
const VECTORS: readonly (readonly [number, string])[] = [
  [59, '94287082'],
  [1_111_111_109, '07081804'],
  [1_111_111_111, '14050471'],
  [1_234_567_890, '89005924'],
  [2_000_000_000, '69279037'],
  [20_000_000_000, '65353130'],
];

describe('TOTP (RFC 6238)', () => {
  it('REQ-211: the RFC 6238 SHA-1 test vectors, as their last six digits', () => {
    for (const [t, eight] of VECTORS) {
      expect(totpAt(SEED, Math.floor(t / TOTP_STEP_SECONDS)), String(t)).toBe(eight.slice(2));
    }
  });

  it('REQ-211: a code verifies in its own step and one either side, and reports that step', () => {
    const now = 1_234_567_890_000;
    const step = Math.floor(now / 1000 / TOTP_STEP_SECONDS);
    for (const offset of [-1, 0, 1]) {
      const code = totpAt(SEED, step + offset);
      expect(verifyTotp(SEED, code, now), String(offset)).toBe(step + offset);
    }
    expect(verifyTotp(SEED, totpAt(SEED, step - 2), now)).toBeNull();
    expect(verifyTotp(SEED, totpAt(SEED, step + 2), now)).toBeNull();
    expect(verifyTotp(SEED, '00000x', now)).toBeNull();
    expect(verifyTotp(SEED, '1234567', now)).toBeNull();
  });

  it('REQ-211: secrets are 20 random bytes, base32 encoded for the authenticator app', () => {
    const a = generateTotpSecret();
    expect(a).toHaveLength(20);
    expect(a.equals(generateTotpSecret())).toBe(false);
    // RFC 4648 test vector, no padding as authenticator apps expect.
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Encode(SEED)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const uri = new URL(otpauthUri(SEED, 'ops@example.com'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(decodeURIComponent(uri.pathname)).toBe('/Relay:ops@example.com');
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      issuer: 'Relay',
      algorithm: 'SHA1',
      digits: '6',
      period: '30',
    });
  });
});
