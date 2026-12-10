import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** Assertions already used (REQ-737): one row per issuer and assertion ID until it expires. */
export interface SamlReplayRepository {
  /** True the first time this key is seen; false when an earlier post used it. */
  firstUse(key: string, expiresAtMs: number): Promise<boolean>;
}

export function createSamlReplayRepository(db: Kysely<Database>): SamlReplayRepository {
  return {
    async firstUse(key, expiresAtMs) {
      const res = await sql<{
        first: boolean;
      }>`SELECT relay_saml_first_use(${key}, ${new Date(expiresAtMs)}) AS first`.execute(db);
      return res.rows[0]?.first === true;
    },
  };
}
