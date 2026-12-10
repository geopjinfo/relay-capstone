import type { TermsAcceptance, TermsAcceptanceRepository } from '@relay/db';
import { describe, expect, it } from 'vitest';
import { termsAcceptance } from '../../../src/services/terms-service.js';

function fakeTerms(accepted: string[] = []) {
  const rows: TermsAcceptance[] = accepted.map((version, i) => ({
    version,
    context: 'signup',
    acceptedAt: new Date(2026, 0, i + 1),
  }));
  const repo: Pick<TermsAcceptanceRepository, 'accept' | 'hasAccepted' | 'latest'> = {
    accept: (_u, version, context) => {
      const row = { version, context, acceptedAt: new Date() };
      rows.push(row);
      return Promise.resolve(row);
    },
    hasAccepted: (_u, version) => Promise.resolve(rows.some((r) => r.version === version)),
    latest: () => Promise.resolve(rows.at(-1) ?? null),
  };
  return { repo, rows };
}

describe('terms acceptance', () => {
  it('REQ-727: a person on the current version is current; anyone else must accept again', async () => {
    expect(await termsAcceptance.status(fakeTerms(['v2']).repo, 'usr_1', 'v2')).toEqual({
      kind: 'current',
    });
    expect(await termsAcceptance.status(fakeTerms(['v1']).repo, 'usr_1', 'v2')).toEqual({
      kind: 'needs_acceptance',
      current: 'v2',
      accepted: 'v1',
    });
    expect(await termsAcceptance.status(fakeTerms().repo, 'usr_1', 'v2')).toEqual({
      kind: 'needs_acceptance',
      current: 'v2',
      accepted: null,
    });
  });

  it('REQ-727: a malformed current version fails by name before the store is touched', async () => {
    const { repo, rows } = fakeTerms();
    await expect(termsAcceptance.status(repo, 'usr_1', 'x'.repeat(41))).rejects.toThrow(
      /malformed/,
    );
    await expect(
      termsAcceptance.accept(repo, {
        userId: 'usr_1',
        acceptedVersion: '-v1',
        current: '-v1',
        context: 'signup',
      }),
    ).rejects.toThrow(/malformed/);
    expect(rows).toEqual([]);
  });

  it('REQ-727: only the current version can be accepted, so a stale form records nothing', async () => {
    const { repo, rows } = fakeTerms();
    expect(
      await termsAcceptance.accept(repo, {
        userId: 'usr_1',
        acceptedVersion: 'v1',
        current: 'v2',
        context: 'signup',
      }),
    ).toEqual({ ok: false, reason: 'terms_outdated' });
    expect(rows).toEqual([]);
    expect(
      await termsAcceptance.accept(repo, {
        userId: 'usr_1',
        acceptedVersion: 'v2',
        current: 'v2',
        context: 'reaccept',
      }),
    ).toEqual({ ok: true });
    expect(rows.map((r) => [r.version, r.context])).toEqual([['v2', 'reaccept']]);
  });
});
