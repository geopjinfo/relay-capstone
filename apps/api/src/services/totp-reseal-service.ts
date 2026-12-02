import type { StoredTotp, UnitOfWork, UserRepository } from '@relay/db';
import type { TotpVault } from '../lib/totp-vault.js';

export interface TotpResealReport {
  /** Raw secrets now sealed under the current KEK. */
  readonly sealed: number;
  /** Sealed secrets moved from a previous KEK to the current one. */
  readonly resealed: number;
  /** Users whose secret didn't open under any configured KEK; left as they were. */
  readonly failed: readonly string[];
  /** Changed by someone else between the read and the write; run again. */
  readonly remaining: number;
}

/**
 * Seals every raw TOTP secret and moves every sealed one to the current KEK (REQ-276, D-409),
 * one user per transaction, each write conditional on the row still holding what was read.
 * Part of `secrets-rewrap`, so one run finishes a KEK rotation for both kinds of secret.
 */
export async function resealTotpSecrets(deps: {
  readonly uow: UnitOfWork<{ readonly users: UserRepository }>;
  readonly vault: TotpVault;
  readonly currentKekId: string;
}): Promise<TotpResealReport> {
  const all = await deps.uow.transaction(async ({ users }) => ({
    ok: true as const,
    rows: await users.totpSecrets(),
  }));
  let sealed = 0;
  let resealed = 0;
  let remaining = 0;
  const failed: string[] = [];
  for (const { userId, totp } of all.rows) {
    if (totp.kind === 'sealed' && totp.kekId === deps.currentKekId) continue;
    let secret: Buffer;
    try {
      secret = deps.vault.open(userId, totp);
    } catch {
      failed.push(userId);
      continue;
    }
    const next: StoredTotp = deps.vault.seal(userId, secret);
    const stored = await deps.uow.transaction(async ({ users }) => ({
      ok: true as const,
      done: await users.storeTotp(userId, totp, next),
    }));
    if (!stored.done) remaining += 1;
    else if (totp.kind === 'raw') sealed += 1;
    else resealed += 1;
  }
  return { sealed, resealed, failed, remaining };
}
