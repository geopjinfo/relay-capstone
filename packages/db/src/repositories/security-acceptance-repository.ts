import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A live (unrevoked) acceptance of a security page warning (REQ-602). */
export interface SecurityAcceptance {
  readonly id: string;
  readonly code: string;
  readonly subject: string;
  readonly reason: string;
  readonly reviewAt: Date | null;
  readonly acceptedBy: string;
  readonly acceptedAt: Date;
}

export interface NewSecurityAcceptance {
  readonly id: string;
  readonly code: string;
  readonly subject: string;
  readonly reason: string;
  readonly reviewAt: Date | null;
  readonly acceptedBy: string;
  /** The caller's clock: the acceptance time, and what "the review date has passed" means. */
  readonly at: Date;
}

export type AcceptOutcome =
  | {
      readonly kind: 'accepted';
      readonly acceptance: SecurityAcceptance;
      /** Lapsed acceptances of the same warning this one replaced, revoked in the same call. */
      readonly replaced: readonly SecurityAcceptance[];
    }
  /** A live acceptance whose review date is still ahead already covers this warning. */
  | { readonly kind: 'already_accepted'; readonly acceptance: SecurityAcceptance };

export interface SecurityAcceptanceRepository {
  /** Every live acceptance, oldest first. */
  list(): Promise<SecurityAcceptance[]>;
  /**
   * Records an acceptance. One whose review date has passed is revoked by `by` first, so
   * accepting again after a review starts a new row rather than editing the old one.
   */
  accept(fields: NewSecurityAcceptance): Promise<AcceptOutcome>;
  /** The revoked acceptance, or null when no live one has this id. */
  revoke(id: string, by: string): Promise<SecurityAcceptance | null>;
}

type Row = {
  id: string;
  code: string;
  subject: string;
  reason: string;
  review_at: Date | null;
  accepted_by: string;
  accepted_at: Date;
};

const toAcceptance = (r: Row): SecurityAcceptance => ({
  id: r.id,
  code: r.code,
  subject: r.subject,
  reason: r.reason,
  reviewAt: r.review_at,
  acceptedBy: r.accepted_by,
  acceptedAt: r.accepted_at,
});

const COLUMNS = [
  'id',
  'code',
  'subject',
  'reason',
  'review_at',
  'accepted_by',
  'accepted_at',
] as const;

export function createSecurityAcceptanceRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): SecurityAcceptanceRepository {
  const ws = scope.workspaceId;
  const live = () =>
    db
      .selectFrom('security_acceptances')
      .select(COLUMNS)
      .where('workspace_id', '=', ws)
      .where('revoked_at', 'is', null);
  return {
    async list() {
      const rows = await live().orderBy('accepted_at').orderBy('id').execute();
      return rows.map(toAcceptance);
    },

    async accept(f) {
      // A lapsed review frees the warning; the old row stays as history.
      const lapsed = await db
        .updateTable('security_acceptances')
        .set({ revoked_at: f.at, revoked_by: f.acceptedBy })
        .where('workspace_id', '=', ws)
        .where('code', '=', f.code)
        .where('subject', '=', f.subject)
        .where('revoked_at', 'is', null)
        .where('review_at', '<=', f.at)
        .returning(COLUMNS)
        .execute();
      const replaced = lapsed.map(toAcceptance);
      // Twice at most: a revoke can commit between a conflict and the read, freeing the warning.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const inserted = await db
          .insertInto('security_acceptances')
          .values({
            id: f.id,
            workspace_id: ws,
            code: f.code,
            subject: f.subject,
            reason: f.reason,
            review_at: f.reviewAt,
            accepted_by: f.acceptedBy,
            accepted_at: f.at,
          })
          .onConflict((oc) =>
            oc
              .columns(['workspace_id', 'code', 'subject'])
              .where('revoked_at', 'is', null)
              .doNothing(),
          )
          .returning(COLUMNS)
          .executeTakeFirst();
        if (inserted !== undefined)
          return { kind: 'accepted', acceptance: toAcceptance(inserted), replaced };
        const existing = await live()
          .where('code', '=', f.code)
          .where('subject', '=', f.subject)
          .executeTakeFirst();
        if (existing !== undefined)
          return { kind: 'already_accepted', acceptance: toAcceptance(existing) };
      }
      throw new Error(`acceptance of ${f.code} kept conflicting with a row that then disappeared`);
    },

    async revoke(id, by) {
      const row = await db
        .updateTable('security_acceptances')
        .set({ revoked_at: sql<Date>`now()`, revoked_by: by })
        .where('workspace_id', '=', ws)
        .where('id', '=', id)
        .where('revoked_at', 'is', null)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : toAcceptance(row);
    },
  };
}
