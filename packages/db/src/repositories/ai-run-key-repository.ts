import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** What the api shows about a workspace's run key; never the key. */
export interface RunKeyRecord {
  readonly keyId: string;
  readonly generation: number;
  readonly mintedAt: Date;
}

/** The key as the worker opens it: sealed under the workspace data key, bound to `generation`. */
export interface SealedRunKey extends RunKeyRecord {
  readonly ciphertext: Buffer;
}

/**
 * A workspace's gateway run key (REQ-416 part two, D-1529). A mint takes the lease in one
 * statement, calls the gateway with no transaction open, then stores the key fenced on the lease,
 * so two mints in a workspace can't store their keys in the other order.
 */
export interface AiRunKeyRepository {
  /** Takes the mint lease when nobody holds a live one. True when this owner now holds it. */
  claim(owner: string, leaseSeconds: number): Promise<boolean>;
  /**
   * The generation the key about to be stored gets, with the row locked for the rest of the
   * transaction; null when `owner` no longer holds a live lease.
   */
  nextGeneration(owner: string): Promise<number | null>;
  /** Stores the sealed key and clears the lease; null when `owner` lost the lease meanwhile. */
  store(
    owner: string,
    keyId: string,
    ciphertext: Buffer,
    generation: number,
  ): Promise<RunKeyRecord | null>;
  /** Gives the lease back after a failed mint, so the next one needn't wait it out. */
  release(owner: string): Promise<void>;
  /** The stored key's id, generation and time; null before the first mint. */
  read(): Promise<RunKeyRecord | null>;
  /** The sealed key for the worker; null before the first mint. */
  readSealed(): Promise<SealedRunKey | null>;
}

export function createAiRunKeyRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): AiRunKeyRepository {
  const ws = scope.workspaceId;

  async function readRow() {
    return db
      .selectFrom('ai_run_keys')
      .select(['key_id', 'ciphertext', 'generation', 'minted_at'])
      .where('workspace_id', '=', ws)
      .executeTakeFirst();
  }

  return {
    async claim(owner, leaseSeconds) {
      const lease = sql<Date>`now() + make_interval(secs => ${leaseSeconds})`;
      const row = await db
        .insertInto('ai_run_keys')
        .values({ workspace_id: ws, lease_owner: owner, lease_expires_at: lease })
        .onConflict((oc) =>
          oc
            .column('workspace_id')
            .doUpdateSet({ lease_owner: owner, lease_expires_at: lease })
            .where(sql<boolean>`coalesce(ai_run_keys.lease_expires_at <= now(), true)`),
        )
        .returning('lease_owner')
        .executeTakeFirst();
      return row?.lease_owner === owner;
    },

    async nextGeneration(owner) {
      const row = await db
        .selectFrom('ai_run_keys')
        .select('generation')
        .where('workspace_id', '=', ws)
        .where('lease_owner', '=', owner)
        .where('lease_expires_at', '>', sql<Date>`now()`)
        .forUpdate()
        .executeTakeFirst();
      return row === undefined ? null : row.generation + 1;
    },

    async store(owner, keyId, ciphertext, generation) {
      const row = await db
        .updateTable('ai_run_keys')
        .set({
          key_id: keyId,
          ciphertext,
          generation,
          minted_at: sql<Date>`now()`,
          lease_owner: null,
          lease_expires_at: null,
        })
        .where('workspace_id', '=', ws)
        .where('lease_owner', '=', owner)
        .where('lease_expires_at', '>', sql<Date>`now()`)
        .where('generation', '=', generation - 1)
        .returning(['key_id', 'generation', 'minted_at'])
        .executeTakeFirst();
      if (row?.key_id == null || row.minted_at === null) return null;
      return { keyId: row.key_id, generation: row.generation, mintedAt: row.minted_at };
    },

    async release(owner) {
      await db
        .updateTable('ai_run_keys')
        .set({ lease_owner: null, lease_expires_at: null })
        .where('workspace_id', '=', ws)
        .where('lease_owner', '=', owner)
        .execute();
    },

    async read() {
      const row = await readRow();
      if (row?.key_id == null || row.minted_at === null) return null;
      return { keyId: row.key_id, generation: row.generation, mintedAt: row.minted_at };
    },

    async readSealed() {
      const row = await readRow();
      if (row?.key_id == null || row.minted_at === null || row.ciphertext === null) return null;
      return {
        keyId: row.key_id,
        generation: row.generation,
        mintedAt: row.minted_at,
        ciphertext: row.ciphertext,
      };
    },
  };
}
