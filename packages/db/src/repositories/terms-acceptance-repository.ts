import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export type TermsContext = 'signup' | 'reaccept';

export interface TermsAcceptance {
  readonly version: string;
  readonly context: TermsContext;
  readonly acceptedAt: Date;
}

/**
 * Terms acceptances (REQ-727, D-2056). Per person, not per workspace, so there is no workspace
 * scope here. Only added, never changed.
 */
export interface TermsAcceptanceRepository {
  /** Records the acceptance; accepting a version already on record keeps the first time. */
  accept(userId: string, version: string, context: TermsContext): Promise<TermsAcceptance>;
  /** The person's most recent acceptance, or null if they never accepted any. */
  latest(userId: string): Promise<TermsAcceptance | null>;
  /** Whether the person has accepted this exact version. */
  hasAccepted(userId: string, version: string): Promise<boolean>;
}

const COLUMNS = ['terms_version', 'context', 'accepted_at'] as const;
const toAcceptance = (r: {
  terms_version: string;
  context: TermsContext;
  accepted_at: Date;
}): TermsAcceptance => ({
  version: r.terms_version,
  context: r.context,
  acceptedAt: r.accepted_at,
});

export function createTermsAcceptanceRepository(db: Kysely<Database>): TermsAcceptanceRepository {
  const one = (userId: string, version: string) =>
    db
      .selectFrom('terms_acceptances')
      .select(COLUMNS)
      .where('user_id', '=', userId)
      .where('terms_version', '=', version)
      .executeTakeFirst();
  return {
    async accept(userId, version, context) {
      const inserted = await db
        .insertInto('terms_acceptances')
        .values({ user_id: userId, terms_version: version, context })
        .onConflict((oc) => oc.columns(['user_id', 'terms_version']).doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      if (inserted !== undefined) return toAcceptance(inserted);
      const existing = await one(userId, version);
      // Rows are never deleted except with the person, so a conflict always leaves one to read.
      if (existing === undefined) throw new Error('terms acceptance conflicted with no row');
      return toAcceptance(existing);
    },

    async latest(userId) {
      const row = await db
        .selectFrom('terms_acceptances')
        .select(COLUMNS)
        .where('user_id', '=', userId)
        .orderBy('accepted_at', 'desc')
        .orderBy('terms_version', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined ? null : toAcceptance(row);
    },

    async hasAccepted(userId, version) {
      return (await one(userId, version)) !== undefined;
    },
  };
}
