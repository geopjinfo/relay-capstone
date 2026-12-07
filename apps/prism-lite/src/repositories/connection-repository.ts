import type pg from 'pg';
import { z } from 'zod';
import { ProviderConnection } from '../provider-connection-dependencies.js';

const ConnectionRow = ProviderConnection.extend({
  workspaceId: z.string(),
  secretRef: z.uuid(),
  kekId: z.string(),
  wrappedKey: z.instanceof(Buffer),
  ciphertext: z.instanceof(Buffer),
});
export type StoredConnection = z.infer<typeof ConnectionRow>;

export interface ConnectionRepository {
  insert(row: StoredConnection): Promise<boolean>;
  list(workspaceId: string): Promise<readonly ProviderConnection[]>;
  find(workspaceId: string, id: string): Promise<StoredConnection | undefined>;
  setEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
  ): Promise<ProviderConnection | undefined>;
}

// A maximal summary is under 7 KiB given the provider, model, URL and key hint schemas.
const MAX_CONNECTIONS_PER_WORKSPACE = 100;

const metadata = `c.id, c.provider, c.base_url AS "baseUrl", c.models, c.enabled,
  c.key_last_four AS "keyLastFour", c.key_fingerprint AS "keyFingerprint"`;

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
          INSERT INTO prism.provider_credentials (workspace_id, id, kek_id, wrapped_key, ciphertext)
          SELECT $1::text, $2::uuid, $3::text, $4::bytea, $5::bytea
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
            s.kek_id AS "kekId", s.wrapped_key AS "wrappedKey", s.ciphertext
          FROM prism.provider_connections c
          JOIN prism.provider_credentials s ON s.workspace_id = c.workspace_id AND s.id = c.secret_ref
          WHERE c.workspace_id = $1 AND c.id = $2`,
        [workspaceId, id],
      );
      return ConnectionRow.optional().parse(result.rows[0]);
    },
    async setEnabled(workspaceId, id, enabled) {
      const result = await pool.query(
        `UPDATE prism.provider_connections c SET enabled = $3
          WHERE c.workspace_id = $1 AND c.id = $2 RETURNING ${metadata}`,
        [workspaceId, id, enabled],
      );
      return ProviderConnection.optional().parse(result.rows[0]);
    },
  };
}
