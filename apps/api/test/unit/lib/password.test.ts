import type * as Argon2 from '@node-rs/argon2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const verifyMock = vi.hoisted(() => vi.fn<(hash: string, password: string) => Promise<boolean>>());
vi.mock('@node-rs/argon2', async (importOriginal) => {
  const real = await importOriginal<typeof Argon2>();
  return { ...real, verify: verifyMock };
});

const { createArgon2Hasher } = await import('../../../src/lib/password.js');

describe('argon2 hasher verify', () => {
  beforeEach(async () => {
    const real = await vi.importActual<typeof Argon2>('@node-rs/argon2');
    verifyMock.mockReset();
    verifyMock.mockImplementation(real.verify);
  });

  it('REQ-211: a malformed stored hash reads as a wrong password', async () => {
    await expect(createArgon2Hasher().verify('not-a-hash', 'pw')).resolves.toBe(false);
  });

  it('REQ-211: the right password verifies and a wrong one does not', async () => {
    const hasher = createArgon2Hasher();
    const stored = await hasher.hash('correct horse battery');
    await expect(hasher.verify(stored, 'correct horse battery')).resolves.toBe(true);
    await expect(hasher.verify(stored, 'wrong')).resolves.toBe(false);
  });

  it('REQ-211: any other argon2 failure is thrown, not read as a wrong password', async () => {
    verifyMock.mockRejectedValue(
      Object.assign(new Error('out of memory'), { code: 'GenericFailure' }),
    );
    await expect(createArgon2Hasher().verify('$argon2id$x', 'pw')).rejects.toThrow('out of memory');
  });
});
