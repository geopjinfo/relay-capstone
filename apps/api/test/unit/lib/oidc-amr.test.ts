import { describe, expect, it } from 'vitest';
import { amrProvesMfa } from '../../../src/lib/oidc-client.js';

describe('amrProvesMfa', () => {
  it('REQ-276: mfa, or methods from two factors, prove MFA; one factor or a bad claim does not', () => {
    for (const amr of [
      ['mfa'],
      ['pwd', 'mfa'],
      ['pwd', 'otp'],
      ['hwk', 'pin'],
      ['swk', 'fpt'],
      ['face', 'sms'],
      ['pwd', 'pop'],
    ]) {
      expect(amrProvesMfa(amr), amr.join(',')).toBe(true);
    }
    for (const amr of [
      undefined,
      null,
      'mfa',
      [],
      ['pwd'],
      ['pwd', 'kba'],
      ['otp', 'sms'],
      ['hwk', 'user'],
      [1, 2],
      ['MFA'],
    ]) {
      expect(amrProvesMfa(amr), JSON.stringify(amr)).toBe(false);
    }
  });
});
