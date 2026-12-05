import { hash, verify } from '@node-rs/argon2';

// argon2id with the library's defaults, which are OWASP's first recommendation (19 MiB, t=2,
// p=1). The PHC string carries them, so raising them later still verifies old hashes.

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** False for a wrong password and for a malformed hash; throws for any other failure. */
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
      } catch (err) {
        // The binding answers InvalidArg for a hash it can't decode; anything else is a real
        // failure and must not pass as a wrong password.
        if (err instanceof Error && 'code' in err && err.code === 'InvalidArg') return false;
        throw err;
      }
    },
  };
}

/** Words a password must not contain, whatever their case (REQ-276, ASVS 6.1.2 and 6.2.11). */
export const PASSWORD_CONTEXT_WORDS = ['relay', 'workflow'] as const;

/**
 * The context word a password contains, or null: the product's names, and the parts of the
 * person's own email of four or more characters (the local part and each domain label but the
 * last), so a password can't be guessed from who it belongs to. Compared case-insensitively.
 */
export function passwordContextWord(password: string, email: string): string | null {
  const lower = password.toLowerCase();
  const [local = '', domain = ''] = email.toLowerCase().split('@');
  const labels = domain.split('.').slice(0, -1);
  const words = [...PASSWORD_CONTEXT_WORDS, local, ...labels].filter((w) => w.length >= 4);
  return words.find((w) => lower.includes(w)) ?? null;
}
