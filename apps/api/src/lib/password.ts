import { hash, verify } from '@node-rs/argon2';

// argon2id with the library's defaults, which are OWASP's first recommendation (19 MiB, t=2,
// p=1). The PHC string carries them, so raising them later still verifies old hashes.

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** False for a wrong password and for a malformed hash; never throws for either. */
  verify(passwordHash: string, password: string): Promise<boolean>;
}

/** The shortest password the operator tool accepts (NIST SP 800-63B: at least 8). */
export const MIN_PASSWORD_LENGTH = 12;

export function createArgon2Hasher(): PasswordHasher {
  return {
    hash: (password) => hash(password),
    async verify(passwordHash, password) {
      try {
        return await verify(passwordHash, password);
      } catch {
        return false;
      }
    },
  };
}
