import { sql, type Kysely } from 'kysely';
import type { Database, EmailOutboxTemplateColumn } from '../schema/tables.js';

export type EmailOutboxTemplate = EmailOutboxTemplateColumn;

export interface NewOutboxEmail {
  /** `eml_` and a UUID; also the send's idempotency key. */
  readonly id: string;
  readonly template: EmailOutboxTemplate;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string | null;
}

/** A pending email this worker now holds the lease on. */
export interface ClaimedOutboxEmail {
  readonly id: string;
  readonly template: EmailOutboxTemplate;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string | null;
  /** Attempts including this one. */
  readonly attempt: number;
}

const secs = (n: number) => sql`make_interval(secs => ${n}::integer)`;

/**
 * The account email outbox (REQ-728, D-2052). The api enqueues inside its own transaction; the
 * worker claims, sends and settles. Every settle is fenced on the lease owner, so a worker whose
 * lease lapsed can't overwrite what the next one did. No workspace scope: account email comes
 * before any workspace.
 */
export interface EmailOutboxRepository {
  enqueue(email: NewOutboxEmail): Promise<void>;
  /** Leases up to `limit` due pending emails, oldest first, skipping rows another worker holds. */
  claim(owner: string, limit: number, leaseSeconds: number): Promise<ClaimedOutboxEmail[]>;
  /** Sent: clears the body. False when this owner no longer holds the lease. */
  markSent(id: string, owner: string, providerMessageId: string): Promise<boolean>;
  /** Sends again after `delaySeconds`, keeping the body. */
  retryLater(id: string, owner: string, delaySeconds: number, error: string): Promise<boolean>;
  /** Gives up: clears the body. */
  markFailed(id: string, owner: string, error: string): Promise<boolean>;
  /**
   * Hands the lease back without counting the attempt, such as when shutdown cut a send short.
   */
  release(id: string, owner: string): Promise<boolean>;
  /** Deletes up to `limit` settled rows older than `olderThanSeconds`. */
  purgeSettled(olderThanSeconds: number, limit: number): Promise<number>;
}

export function createEmailOutboxRepository(db: Kysely<Database>): EmailOutboxRepository {
  const settle = (id: string, owner: string) =>
    db
      .updateTable('email_outbox')
      .where('id', '=', id)
      .where('status', '=', 'pending')
      .where('lease_owner', '=', owner);
  const done = (r: { numUpdatedRows: bigint }) => r.numUpdatedRows > 0n;
  const clip = (error: string) => error.slice(0, 500);

  return {
    async enqueue(e) {
      await db
        .insertInto('email_outbox')
        .values({
          id: e.id,
          template: e.template,
          to_address: e.to,
          subject: e.subject,
          body_text: e.text,
          body_html: e.html,
        })
        .execute();
    },

    async claim(owner, limit, leaseSeconds) {
      // SKIP LOCKED, so workers draining at once never wait on, or take, each other's rows. A
      // lapsed lease makes the row due again.
      const res = await sql<{
        id: string;
        template: EmailOutboxTemplate;
        to_address: string;
        subject: string;
        body_text: string;
        body_html: string | null;
        attempts: number;
      }>`
        UPDATE email_outbox AS o
           SET lease_owner = ${owner},
               lease_expires_at = now() + ${secs(leaseSeconds)},
               attempts = o.attempts + 1
         WHERE o.id IN (
           SELECT id FROM email_outbox
            WHERE status = 'pending' AND next_attempt_at <= now()
              AND (lease_expires_at IS NULL OR lease_expires_at <= now())
            ORDER BY next_attempt_at, id
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED)
        RETURNING o.id, o.template, o.to_address, o.subject, o.body_text, o.body_html, o.attempts`.execute(
        db,
      );
      return res.rows
        .map((r) => ({
          id: r.id,
          template: r.template,
          to: r.to_address,
          subject: r.subject,
          text: r.body_text,
          html: r.body_html,
          attempt: r.attempts,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async markSent(id, owner, providerMessageId) {
      const r = await settle(id, owner)
        .set({
          status: 'sent',
          provider_message_id: providerMessageId.slice(0, 256),
          settled_at: sql<Date>`now()`,
          subject: null,
          body_text: null,
          body_html: null,
          lease_owner: null,
          lease_expires_at: null,
          last_error: null,
        })
        .executeTakeFirst();
      return done(r);
    },

    async retryLater(id, owner, delaySeconds, error) {
      const r = await settle(id, owner)
        .set({
          next_attempt_at: sql<Date>`now() + ${secs(delaySeconds)}`,
          lease_owner: null,
          lease_expires_at: null,
          last_error: clip(error),
        })
        .executeTakeFirst();
      return done(r);
    },

    async markFailed(id, owner, error) {
      const r = await settle(id, owner)
        .set({
          status: 'failed',
          settled_at: sql<Date>`now()`,
          subject: null,
          body_text: null,
          body_html: null,
          lease_owner: null,
          lease_expires_at: null,
          last_error: clip(error),
        })
        .executeTakeFirst();
      return done(r);
    },

    async release(id, owner) {
      const r = await settle(id, owner)
        .set({
          attempts: sql<number>`greatest(attempts - 1, 0)`,
          lease_owner: null,
          lease_expires_at: null,
        })
        .executeTakeFirst();
      return done(r);
    },

    async purgeSettled(olderThanSeconds, limit) {
      const res = await sql`
        DELETE FROM email_outbox WHERE id IN (
          SELECT id FROM email_outbox
           WHERE status <> 'pending' AND settled_at < now() - ${secs(olderThanSeconds)}
           ORDER BY settled_at
           LIMIT ${limit}
           FOR UPDATE SKIP LOCKED)`.execute(db);
      return Number(res.numAffectedRows ?? 0n);
    },
  };
}
