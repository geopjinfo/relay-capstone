import { KeyUnavailableError, SealOpenError } from '@relay/clients';
import type { StoredTotp, UnitOfWork } from '@relay/db';
import { describe, expect, it } from 'vitest';
import type { TotpVault } from '../../../src/lib/totp-vault.js';
import { resealTotpSecrets, type TotpUsers } from '../../../src/services/totp-reseal-service.js';

const sealed = (kekId: string): StoredTotp => ({
  kind: 'sealed',
  sealed: Buffer.from('opaque'),
  kekId,
});

function setup(rows: readonly { userId: string; totp: StoredTotp }[], open: TotpVault['open']) {
  const stored: string[] = [];
  const users: TotpUsers = {
    totpSecrets: () => Promise.resolve(rows),
    storeTotp: (userId) => {
      stored.push(userId);
      return Promise.resolve(true);
    },
  };
  const uow: UnitOfWork<{ readonly users: TotpUsers }> = {
    transaction: (fn) => fn({ users }),
  };
  const vault: TotpVault = {
    sealing: true,
    open,
    seal: () => sealed('kek-new'),
  };
  return { stored, run: () => resealTotpSecrets({ uow, vault, currentKekId: 'kek-new' }) };
}

describe('resealTotpSecrets', () => {
  it("REQ-276: a secret that doesn't open is reported with its user and the error's kind, never its message", async () => {
    const leak = 'secret-bearing detail';
    const { run, stored } = setup(
      [
        { userId: 'u_wrong', totp: sealed('kek-old') },
        { userId: 'u_nokey', totp: sealed('kek-gone') },
        { userId: 'u_coded', totp: sealed('kek-old') },
        { userId: 'u_ok', totp: sealed('kek-old') },
      ],
      (userId) => {
        if (userId === 'u_wrong') throw new SealOpenError(leak);
        if (userId === 'u_nokey') throw new KeyUnavailableError(leak);
        if (userId === 'u_coded')
          throw Object.assign(new Error(leak), { code: 'ERR_OSSL_BAD_DECRYPT' });
        return Buffer.alloc(20);
      },
    );
    const report = await run();
    expect(report.failed).toEqual([
      { userId: 'u_wrong', kind: 'SealOpenError' },
      { userId: 'u_nokey', kind: 'KeyUnavailableError' },
      { userId: 'u_coded', kind: 'ERR_OSSL_BAD_DECRYPT' },
    ]);
    expect(JSON.stringify(report)).not.toContain(leak);
    expect(report.resealed).toBe(1);
    expect(stored).toEqual(['u_ok']);
  });

  it('REQ-276: a code or name that is not a plain token never reaches the report', async () => {
    const leak = 'wrapped key 9f8e7d';
    class Odd extends Error {}
    Object.defineProperty(Odd, 'name', { value: leak });
    const { run } = setup(
      [
        { userId: 'u_code', totp: sealed('kek-old') },
        { userId: 'u_name', totp: sealed('kek-old') },
        { userId: 'u_class', totp: sealed('kek-old') },
      ],
      (userId) => {
        if (userId === 'u_code') throw Object.assign(new SealOpenError('x'), { code: leak });
        if (userId === 'u_name') throw Object.assign(new Error('x'), { name: leak });
        if (userId === 'u_class') throw new Odd('x');
        return Buffer.alloc(20);
      },
    );
    const report = await run();
    expect(report.failed).toEqual([
      { userId: 'u_code', kind: 'SealOpenError' },
      { userId: 'u_name', kind: 'Error' },
      { userId: 'u_class', kind: 'Error' },
    ]);
    expect(JSON.stringify(report)).not.toContain(leak);
  });
});
