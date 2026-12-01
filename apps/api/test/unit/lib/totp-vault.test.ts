import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createLocalKekSealer, KeyUnavailableError, SealOpenError, kekId } from '@relay/clients';
import { createTotpVault } from '../../../src/lib/totp-vault.js';

describe('TOTP vault', () => {
  it('REQ-276: with a KEK a secret is sealed to its user, opens under that or a previous KEK, and not on another row', () => {
    const old = randomBytes(32);
    const kek = randomBytes(32);
    const secret = randomBytes(20);
    const sealedOld = createTotpVault(createLocalKekSealer(old)).seal('usr_a', secret);
    expect(sealedOld).toMatchObject({ kind: 'sealed', kekId: kekId(old) });
    if (sealedOld.kind !== 'sealed') throw new Error('expected sealed');
    expect(sealedOld.sealed).toHaveLength(49);
    expect(sealedOld.sealed.includes(secret)).toBe(false);

    const rotated = createTotpVault(createLocalKekSealer(kek, [old]));
    expect(rotated.open('usr_a', sealedOld)).toEqual(secret);
    expect(() => rotated.open('usr_b', sealedOld)).toThrow(SealOpenError);
    expect(() => createTotpVault(createLocalKekSealer(kek)).open('usr_a', sealedOld)).toThrow(
      KeyUnavailableError,
    );
    expect(() => createTotpVault(null).open('usr_a', sealedOld)).toThrow(KeyUnavailableError);
  });

  it('REQ-276: without a KEK a secret stays raw, and a raw one opens with or without a KEK', () => {
    const secret = randomBytes(20);
    const none = createTotpVault(null);
    expect(none.sealing).toBe(false);
    expect(none.seal('usr_a', secret)).toEqual({ kind: 'raw', secret });
    expect(
      createTotpVault(createLocalKekSealer(randomBytes(32))).open('usr_a', { kind: 'raw', secret }),
    ).toEqual(secret);
  });
});
