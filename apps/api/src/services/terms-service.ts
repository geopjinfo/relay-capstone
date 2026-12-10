import type { TermsAcceptanceRepository } from '@relay/db';

/** What a sign-in or sign-up needs from the terms check (REQ-727, D-2056). */
export type TermsStatus =
  | { readonly kind: 'current' }
  /** Never accepted, or accepted an older version: the console asks again before going on. */
  | {
      readonly kind: 'needs_acceptance';
      readonly current: string;
      readonly accepted: string | null;
    };

/** The version sign-up asks for when RELAY_TERMS_VERSION is unset (REQ-727). */
export const DEFAULT_TERMS_VERSION = '2026-12-01';

// The table's check (0134): a malformed RELAY_TERMS_VERSION should fail here, by name, not as a 500.
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const assertVersion = (v: string): void => {
  if (!VERSION.test(v))
    throw new Error(`terms version ${JSON.stringify(v.slice(0, 50))} is malformed`);
};

type Terms = Pick<TermsAcceptanceRepository, 'accept' | 'hasAccepted' | 'latest'>;

/**
 * Terms acceptance against the install's current version (RELAY_TERMS_VERSION when the sign-up
 * route is wired). Each call takes the repository from the caller's unit of work, so a sign-up
 * records it in the same transaction that creates the person.
 */
export const termsAcceptance = {
  async status(terms: Terms, userId: string, current: string): Promise<TermsStatus> {
    assertVersion(current);
    if (await terms.hasAccepted(userId, current)) return { kind: 'current' };
    const latest = await terms.latest(userId);
    return { kind: 'needs_acceptance', current, accepted: latest?.version ?? null };
  },

  /**
   * Records acceptance of the version the person saw. Only the current version counts: a form
   * left open across a terms update must be shown the new text, not recorded against the old.
   */
  async accept(
    terms: Terms,
    input: {
      readonly userId: string;
      readonly acceptedVersion: string;
      readonly current: string;
      readonly context: 'signup' | 'reaccept';
    },
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'terms_outdated' }> {
    assertVersion(input.current);
    if (input.acceptedVersion !== input.current) return { ok: false, reason: 'terms_outdated' };
    await terms.accept(input.userId, input.current, input.context);
    return { ok: true };
  },
};
