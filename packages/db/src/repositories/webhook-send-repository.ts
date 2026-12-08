import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** A delivery a worker holds the lease on, with what it needs to sign and send it. */
export interface ClaimedDelivery {
  readonly id: string;
  readonly workspaceId: string;
  readonly endpointId: string;
  /** What the endpoint receives (REQ-440); the sender renders the body for it. */
  readonly kind: 'standard' | 'slack' | 'teams' | 'email' | 'teams_bot';
  readonly url: string;
  readonly payload: unknown;
  /** Attempts before this one. */
  readonly attempts: number;
  /** Times redelivered by hand (REQ-463). */
  readonly redeliveries: number;
  readonly secretVersion: number;
  readonly secretCiphertext: Buffer;
}

export interface FailedAttempt {
  /** The receiver's HTTP status, or null when nothing came back. */
  readonly status: number | null;
  readonly error: string;
  /** When to try again; null gives up and marks the delivery `dead`. */
  readonly retryAt: Date | null;
  /** An endpoint whose deliveries have all failed for this long is disabled as `failing`. */
  readonly disableAfterSeconds: number;
}

/** What recording a failure did; `leaseLost` when another worker took the delivery meanwhile. */
export interface FailureOutcome {
  readonly leaseLost: boolean;
  readonly endpointDisabled: boolean;
}

/**
 * The worker's side of outbound webhooks (REQ-237, D-339): every workspace, since the worker
 * role's policies on both tables are open and the sender serves them all. Each write is fenced
 * on the lease owner, so a worker whose lease lapsed can't overwrite the next one's outcome.
 */
export interface WebhookSendRepository {
  /**
   * Leases up to `limit` due, pending deliveries of enabled endpoints, oldest due first, for
   * `leaseSeconds`. SKIP LOCKED, so workers never take the same row.
   */
  claim(owner: string, leaseSeconds: number, limit: number): Promise<readonly ClaimedDelivery[]>;
  /** A 2xx: the delivery is done and the endpoint's failure streak ends. False if the lease was lost. */
  succeeded(id: string, owner: string, status: number): Promise<boolean>;
  failed(id: string, owner: string, attempt: FailedAttempt): Promise<FailureOutcome>;
  /** Gives the lease back without counting an attempt (nothing was sent). */
  release(id: string, owner: string, retryAt: Date): Promise<void>;
  /** Deletes up to `limit` succeeded or dead deliveries created more than `olderThanSeconds` ago. */
  purge(olderThanSeconds: number, limit: number): Promise<number>;
}

/** `last_error` holds at most 500 characters. */
const clip = (s: string): string => (s.length > 500 ? `${s.slice(0, 497)}...` : s);

export function createWebhookSendRepository(db: Kysely<Database>): WebhookSendRepository {
  return {
    async claim(owner, leaseSeconds, limit) {
      const res = await sql<{
        id: string;
        workspace_id: string;
        endpoint_id: string;
        payload: unknown;
        attempts: number;
        redeliveries: number;
        kind: string;
        url: string;
        secret_version: number;
        secret_ciphertext: Buffer;
      }>`
        WITH due AS (
          SELECT d.id FROM webhook_deliveries d
            JOIN webhook_endpoints e ON e.id = d.endpoint_id AND e.workspace_id = d.workspace_id
           WHERE d.state = 'pending' AND d.next_attempt_at <= now() AND e.disabled_at IS NULL
             AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= now())
           ORDER BY d.next_attempt_at
           LIMIT ${limit}
             FOR UPDATE OF d SKIP LOCKED
        )
        UPDATE webhook_deliveries d
           SET lease_owner = ${owner},
               lease_expires_at = now() + make_interval(secs => ${leaseSeconds})
          FROM due, webhook_endpoints e
         WHERE d.id = due.id AND e.id = d.endpoint_id AND e.workspace_id = d.workspace_id
        RETURNING d.id, d.workspace_id, d.endpoint_id, d.payload, d.attempts, d.redeliveries, e.kind, e.url,
                  e.secret_version, e.secret_ciphertext`.execute(db);
      return res.rows.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        endpointId: r.endpoint_id,
        kind:
          r.kind === 'slack' || r.kind === 'teams' || r.kind === 'email' || r.kind === 'teams_bot'
            ? r.kind
            : 'standard',
        url: r.url,
        payload: r.payload,
        attempts: r.attempts,
        redeliveries: r.redeliveries,
        secretVersion: r.secret_version,
        secretCiphertext: r.secret_ciphertext,
      }));
    },
    async succeeded(id, owner, status) {
      const row = await db
        .updateTable('webhook_deliveries')
        .set({
          state: 'succeeded',
          attempts: sql<number>`attempts + 1`,
          last_attempt_at: sql<Date>`now()`,
          last_status: status,
          last_error: null,
          delivered_at: sql<Date>`now()`,
          lease_owner: null,
          lease_expires_at: null,
        })
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .returning('endpoint_id')
        .executeTakeFirst();
      if (row === undefined) return false;
      await db
        .updateTable('webhook_endpoints')
        .set({ failing_since: null, updated_at: sql<Date>`now()` })
        .where('id', '=', row.endpoint_id)
        .where('failing_since', 'is not', null)
        .execute();
      return true;
    },
    async failed(id, owner, a) {
      const row = await db
        .updateTable('webhook_deliveries')
        .set({
          attempts: sql<number>`attempts + 1`,
          last_attempt_at: sql<Date>`now()`,
          last_status: a.status,
          last_error: clip(a.error),
          lease_owner: null,
          lease_expires_at: null,
          ...(a.retryAt === null ? { state: 'dead' } : { next_attempt_at: a.retryAt }),
        })
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .returning('endpoint_id')
        .executeTakeFirst();
      if (row === undefined) return { leaseLost: true, endpointDisabled: false };
      // The streak starts at the first failure since the last success; once it is older than the
      // window, the endpoint is disabled. A disable by hand is left as it is.
      const disabled = await sql<{ id: string }>`
        UPDATE webhook_endpoints
           SET failing_since = coalesce(failing_since, now()),
               disabled_at = now(),
               disabled_reason = 'failing',
               updated_at = now()
         WHERE id = ${row.endpoint_id} AND disabled_at IS NULL
           AND failing_since <= now() - make_interval(secs => ${a.disableAfterSeconds})
        RETURNING id`.execute(db);
      if (disabled.rows.length > 0) {
        // Parked at the end of the due index until the endpoint is enabled again.
        await db
          .updateTable('webhook_deliveries')
          .set({ next_attempt_at: sql<Date>`'infinity'` })
          .where('endpoint_id', '=', row.endpoint_id)
          .where('state', '=', 'pending')
          .execute();
      }
      if (disabled.rows.length === 0) {
        await db
          .updateTable('webhook_endpoints')
          .set({ failing_since: sql<Date>`now()`, updated_at: sql<Date>`now()` })
          .where('id', '=', row.endpoint_id)
          .where('failing_since', 'is', null)
          .execute();
      }
      return { leaseLost: false, endpointDisabled: disabled.rows.length > 0 };
    },
    async release(id, owner, retryAt) {
      await db
        .updateTable('webhook_deliveries')
        .set({ lease_owner: null, lease_expires_at: null, next_attempt_at: retryAt })
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .execute();
    },
    async purge(olderThanSeconds, limit) {
      const res = await sql`
        DELETE FROM webhook_deliveries WHERE id IN (
          SELECT id FROM webhook_deliveries
           WHERE state <> 'pending'
             AND created_at < now() - make_interval(secs => ${olderThanSeconds})
           ORDER BY created_at
           LIMIT ${limit})`.execute(db);
      return Number(res.numAffectedRows ?? 0n);
    },
  };
}
