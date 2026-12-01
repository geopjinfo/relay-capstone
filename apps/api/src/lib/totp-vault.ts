import { KeyUnavailableError, totpAad, type KekSealer } from '@relay/clients';
import type { StoredTotp } from '@relay/db';
import { TOTP_SECRET_BYTES } from './totp.js';

/**
 * Where a local user's TOTP secret is sealed and opened (REQ-276, D-409). With a secrets KEK, a
 * new secret is stored sealed under it, bound to the user id; without one it is stored raw, as
 * before. Opening takes either form, so raw rows keep working until `secrets-rewrap` seals them.
 */
export interface TotpVault {
  /** Whether new secrets are sealed: a KEK is configured. */
  readonly sealing: boolean;
  seal(userId: string, secret: Buffer): StoredTotp;
  /** Throws KeyUnavailableError without the right KEK, and SealOpenError for bytes that don't open. */
  open(userId: string, stored: StoredTotp): Buffer;
}

export function createTotpVault(sealer: KekSealer | null): TotpVault {
  return {
    sealing: sealer !== null,
    seal(userId, secret) {
      if (secret.length !== TOTP_SECRET_BYTES)
        throw new RangeError(`a TOTP secret is ${String(TOTP_SECRET_BYTES)} bytes`);
      if (sealer === null) return { kind: 'raw', secret };
      const s = sealer.seal(secret, totpAad(userId));
      return { kind: 'sealed', sealed: s.sealed, kekId: s.kekId };
    },
    open(userId, stored) {
      if (stored.kind === 'raw') return stored.secret;
      if (sealer === null)
        throw new KeyUnavailableError('a sealed TOTP secret needs RELAY_SECRETS_KEK');
      return sealer.open({ kekId: stored.kekId, sealed: stored.sealed }, totpAad(userId));
    },
  };
}
