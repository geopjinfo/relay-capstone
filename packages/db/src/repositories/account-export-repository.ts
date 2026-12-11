import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

export interface AccountExportSummary {
  readonly id: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly bytes: number;
}

export type CreateAccountExportOutcome = 'created' | 'not_found' | 'too_soon';
const OUTCOMES: readonly string[] = ['created', 'not_found', 'too_soon'];
const isOutcome = (v: unknown): v is CreateAccountExportOutcome =>
  typeof v === 'string' && OUTCOMES.includes(v);

/**
 * Export my data (REQ-726 part three, D-2407). The api holds no grant on `account_exports`; owner's
 * functions build, list and read only the caller's own, since what they gather spans workspaces.
 */
export interface AccountExportRepository {
  /** Builds and keeps an export for 7 days; `too_soon` while one is under an hour old. */
  create(userId: string, id: string): Promise<CreateAccountExportOutcome>;
  /** The user's exports that have not lapsed, newest first, at most 20. */
  list(userId: string): Promise<readonly AccountExportSummary[]>;
  /** The export's JSON text, or null when it isn't the user's or has lapsed. */
  document(userId: string, id: string): Promise<{ text: string; createdAt: Date } | null>;
  /** Deletes up to `limit` lapsed exports, anyone's, oldest first; how many went. */
  purgeLapsed(limit: number): Promise<number>;
}

export function createAccountExportRepository(db: Kysely<Database>): AccountExportRepository {
  return {
    async create(userId, id) {
      const { rows } = await sql<{ outcome: unknown }>`
        SELECT relay_create_account_export(${userId}, ${id}) AS outcome`.execute(db);
      const outcome = rows[0]?.outcome;
      if (!isOutcome(outcome)) throw new Error('relay_create_account_export answered unexpectedly');
      return outcome;
    },

    async list(userId) {
      const { rows } = await sql<{
        id: string;
        created_at: Date;
        expires_at: Date;
        bytes: number;
      }>`SELECT id, created_at, expires_at, bytes FROM relay_account_exports(${userId})`.execute(
        db,
      );
      return rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        bytes: r.bytes,
      }));
    },

    async purgeLapsed(limit) {
      const { rows } = await sql<{ n: number }>`
        SELECT relay_purge_account_exports(${limit}) AS n`.execute(db);
      return rows[0]?.n ?? 0;
    },

    async document(userId, id) {
      const { rows } = await sql<{ document: string; created_at: Date }>`
        SELECT document, created_at FROM relay_account_export_document(${userId}, ${id})`.execute(
        db,
      );
      const row = rows[0];
      return row === undefined ? null : { text: row.document, createdAt: row.created_at };
    },
  };
}
