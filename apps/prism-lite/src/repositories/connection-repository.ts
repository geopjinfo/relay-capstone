import type pg from 'pg';
import { z } from 'zod';
import { ProviderConnection, ProviderKey } from '../provider-connection-dependencies.js';

const SealedKey = z.object({
  secretRef: z.uuid(),
  kekId: z.string(),
  wrappedKey: z.instanceof(Buffer),
  ciphertext: z.instanceof(Buffer),
});
export type SealedKey = z.infer<typeof SealedKey>;

const ConnectionRow = ProviderConnection.extend({
  ...SealedKey.shape,
  workspaceId: z.string(),
  /** The current key was revoked and nothing active replaced it (REQ-412). */
  currentRevoked: z.boolean(),
  /** The other active key during a rotation, tried once when the provider refuses the current. */
  previous: SealedKey.nullable(),
});
export type StoredConnection = z.infer<typeof ConnectionRow>;

export type NewConnection = Omit<StoredConnection, 'currentRevoked' | 'previous'>;

export interface NewKey extends SealedKey {
  readonly keyLastFour: string;
  readonly keyFingerprint: string;
}

export type KeyChange = 'ok' | 'not_found' | 'rotation_in_progress' | 'key_limit';
export type KeyError = 'auth_failed' | 'probe_failed';

export interface ConnectionRepository {
  insert(row: NewConnection): Promise<boolean>;
  list(workspaceId: string): Promise<readonly ProviderConnection[]>;
  find(workspaceId: string, id: string): Promise<StoredConnection | undefined>;
  setEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
  ): Promise<ProviderConnection | undefined>;
  /** Adds a key as the current one; the one it replaces stays active as the previous key. */
  rotate(workspaceId: string, id: string, key: NewKey): Promise<KeyChange>;
  revoke(workspaceId: string, id: string, keyId: string): Promise<'ok' | 'not_found'>;
  keys(workspaceId: string, id: string): Promise<ProviderKey[] | undefined>;
  /** Records the last error on a key, or clears it with null. */
  recordKeyError(workspaceId: string, keyId: string, error: KeyError | null): Promise<void>;
}

// A maximal summary is under 7 KiB given the provider, model, URL and key hint schemas.
const MAX_CONNECTIONS_PER_WORKSPACE = 100;
// Revoked keys are kept so their history shows; this bounds that history and the list size.
export const MAX_KEYS_PER_CONNECTION = 50;
const MAX_ACTIVE_KEYS = 2;

const UTC = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const metadata = `c.id, c.provider, c.base_url AS "baseUrl", c.models, c.enabled,
  c.key_last_four AS "keyLastFour", c.key_fingerprint AS "keyFingerprint"`;

/** One READ COMMITTED transaction; a client whose rollback failed is discarded, not reused. */
async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/** Locks the connection row, so key changes to one connection run one at a time. */
async function lockConnection(
  client: pg.PoolClient,
  workspaceId: string,
  id: string,
): Promise<string | undefined> {
  const locked = await client.query<{ secret_ref: string }>(
    `SELECT secret_ref FROM prism.provider_connections
      WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
    [workspaceId, id],
  );
  return locked.rows[0]?.secret_ref;
}

const KeyRow = ProviderKey;
const FoundRow = ConnectionRow.omit({ previous: true }).extend({
  prevRef: z.uuid().nullable(),
  prevKekId: z.string().nullable(),
  prevWrappedKey: z.instanceof(Buffer).nullable(),
  prevCiphertext: z.instanceof(Buffer).nullable(),
});
const Counts = z.object({ total: z.coerce.number(), active: z.coerce.number() });

export function createConnectionRepository(pool: pg.Pool): ConnectionRepository {
  return {
    async insert(row) {
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        // A second statement gets a fresh snapshot after the preceding registration commits.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('prism.provider_connections:' || $1, 0))",
          [row.workspaceId],
        );
        const result = await client.query(
          `WITH secret AS (
          INSERT INTO prism.provider_credentials
            (workspace_id, id, kek_id, wrapped_key, ciphertext, connection_id, key_last_four,
             key_fingerprint)
          SELECT $1::text, $2::uuid, $3::text, $4::bytea, $5::bytea, $6::uuid, $10::text, $11::text
          WHERE (SELECT count(*) FROM prism.provider_connections WHERE workspace_id = $1) < $12
          RETURNING workspace_id, id
        )
        INSERT INTO prism.provider_connections
          (workspace_id, secret_ref, id, provider, base_url, models, key_last_four, key_fingerprint)
        SELECT workspace_id, id, $6, $7, $8, $9, $10, $11 FROM secret`,
          [
            row.workspaceId,
            row.secretRef,
            row.kekId,
            row.wrappedKey,
            row.ciphertext,
            row.id,
            row.provider,
            row.baseUrl,
            row.models,
            row.keyLastFour,
            row.keyFingerprint,
            MAX_CONNECTIONS_PER_WORKSPACE,
          ],
        );
        await client.query('COMMIT');
        return result.rowCount === 1;
      } catch (error) {
        // Discard the connection if we cannot roll back its transaction.
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    async list(workspaceId) {
      const result = await pool.query(
        `SELECT ${metadata} FROM prism.provider_connections c WHERE c.workspace_id = $1 ORDER BY c.id`,
        [workspaceId],
      );
      return z.array(ProviderConnection).parse(result.rows);
    },
    async find(workspaceId, id) {
      const result = await pool.query(
        `SELECT ${metadata}, c.workspace_id AS "workspaceId", c.secret_ref AS "secretRef",
            s.kek_id AS "kekId", s.wrapped_key AS "wrappedKey", s.ciphertext,
            s.revoked_at IS NOT NULL AS "currentRevoked",
            p.id AS "prevRef", p.kek_id AS "prevKekId", p.wrapped_key AS "prevWrappedKey",
            p.ciphertext AS "prevCiphertext"
          FROM prism.provider_connections c
          JOIN prism.provider_credentials s ON s.workspace_id = c.workspace_id AND s.id = c.secret_ref
          LEFT JOIN LATERAL (
            SELECT o.id, o.kek_id, o.wrapped_key, o.ciphertext FROM prism.provider_credentials o
            WHERE o.workspace_id = c.workspace_id AND o.connection_id = c.id
              AND o.id <> c.secret_ref AND o.revoked_at IS NULL
            ORDER BY o.created_at DESC LIMIT 1
          ) p ON true
          WHERE c.workspace_id = $1 AND c.id = $2`,
        [workspaceId, id],
      );
      const row = FoundRow.optional().parse(result.rows[0]);
      if (row === undefined) return undefined;
      const { prevRef, prevKekId, prevWrappedKey, prevCiphertext, ...rest } = row;
      return {
        ...rest,
        previous:
          prevRef === null ||
          prevKekId === null ||
          prevWrappedKey === null ||
          prevCiphertext === null
            ? null
            : {
                secretRef: prevRef,
                kekId: prevKekId,
                wrappedKey: prevWrappedKey,
                ciphertext: prevCiphertext,
              },
      };
    },
    async setEnabled(workspaceId, id, enabled) {
      const result = await pool.query(
        `UPDATE prism.provider_connections c SET enabled = $3
          WHERE c.workspace_id = $1 AND c.id = $2 RETURNING ${metadata}`,
        [workspaceId, id, enabled],
      );
      return ProviderConnection.optional().parse(result.rows[0]);
    },
    async rotate(workspaceId, id, key) {
      return inTransaction(pool, async (client): Promise<KeyChange> => {
        // Counted after the lock, so a rotation that just committed is seen.
        if ((await lockConnection(client, workspaceId, id)) === undefined) return 'not_found';
        const counts = Counts.parse(
          (
            await client.query(
              `SELECT count(*) AS total, count(*) FILTER (WHERE revoked_at IS NULL) AS active
                FROM prism.provider_credentials WHERE workspace_id = $1 AND connection_id = $2`,
              [workspaceId, id],
            )
          ).rows[0],
        );
        if (counts.total >= MAX_KEYS_PER_CONNECTION) return 'key_limit';
        if (counts.active >= MAX_ACTIVE_KEYS) return 'rotation_in_progress';
        await client.query(
          `INSERT INTO prism.provider_credentials
            (workspace_id, id, kek_id, wrapped_key, ciphertext, connection_id, key_last_four,
             key_fingerprint)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            workspaceId,
            key.secretRef,
            key.kekId,
            key.wrappedKey,
            key.ciphertext,
            id,
            key.keyLastFour,
            key.keyFingerprint,
          ],
        );
        await client.query(
          `UPDATE prism.provider_connections
            SET secret_ref = $3, key_last_four = $4, key_fingerprint = $5
            WHERE workspace_id = $1 AND id = $2`,
          [workspaceId, id, key.secretRef, key.keyLastFour, key.keyFingerprint],
        );
        return 'ok';
      });
    },
    async revoke(workspaceId, id, keyId) {
      return inTransaction(pool, async (client): Promise<'ok' | 'not_found'> => {
        const current = await lockConnection(client, workspaceId, id);
        if (current === undefined) return 'not_found';
        const revoked = await client.query(
          `UPDATE prism.provider_credentials SET revoked_at = coalesce(revoked_at, now())
            WHERE workspace_id = $1 AND connection_id = $2 AND id = $3`,
          [workspaceId, id, keyId],
        );
        if (revoked.rowCount !== 1) return 'not_found';
        if (keyId !== current) return 'ok';
        // The previous key, if any, takes over; with none the connection keeps pointing at the
        // revoked key, which every call refuses until a new one is rotated in.
        await client.query(
          `UPDATE prism.provider_connections c
            SET secret_ref = o.id, key_last_four = o.key_last_four, key_fingerprint = o.key_fingerprint
            FROM (
              SELECT id, key_last_four, key_fingerprint FROM prism.provider_credentials
              WHERE workspace_id = $1 AND connection_id = $2 AND revoked_at IS NULL
              ORDER BY created_at DESC LIMIT 1
            ) o
            WHERE c.workspace_id = $1 AND c.id = $2`,
          [workspaceId, id],
        );
        return 'ok';
      });
    },
    async keys(workspaceId, id) {
      const result = await pool.query(
        `SELECT s.id,
            CASE WHEN s.revoked_at IS NOT NULL THEN 'revoked'
                 WHEN s.id = c.secret_ref THEN 'current' ELSE 'previous' END AS state,
            s.key_last_four AS "keyLastFour", s.key_fingerprint AS "keyFingerprint",
            ${UTC('s.created_at')} AS "createdAt", ${UTC('s.revoked_at')} AS "revokedAt",
            s.last_error AS "lastError", ${UTC('s.last_error_at')} AS "lastErrorAt"
          FROM prism.provider_connections c
          LEFT JOIN prism.provider_credentials s
            ON s.workspace_id = c.workspace_id AND s.connection_id = c.id
          WHERE c.workspace_id = $1 AND c.id = $2
          ORDER BY s.created_at DESC, s.id`,
        [workspaceId, id],
      );
      if (result.rows.length === 0) return undefined;
      return z.array(KeyRow).parse(result.rows);
    },
    async recordKeyError(workspaceId, keyId, error) {
      await pool.query(
        `UPDATE prism.provider_credentials
          SET last_error = $3, last_error_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END
          WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, keyId, error],
      );
    },
  };
}
