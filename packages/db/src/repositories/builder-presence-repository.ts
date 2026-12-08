import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** Viewers one read returns; a workflow open in more tabs than this shows the first by label. */
export const LIVE_LIMIT = 50;

/** Who has a workflow's builder open (REQ-330). */
export interface PresenceRow {
  readonly principal: string;
  readonly label: string;
  readonly editing: boolean;
  readonly seenAt: Date;
}

/** The soft edit lock: who edits now, until when, and whom they took it from. */
export interface LockRow {
  readonly holder: string;
  readonly holderLabel: string;
  readonly expiresAt: Date;
  readonly takenFrom: string | null;
}

export interface Presence {
  readonly principal: string;
  readonly label: string;
}

export interface BuilderPresenceRepository {
  /** Records that `who` has the builder open now, and whether it is editing. */
  touch(workflowId: string, who: Presence, editing: boolean): Promise<void>;
  /** Rows seen within `windowSeconds`, by label, at most `LIVE_LIMIT`. */
  live(workflowId: string, windowSeconds: number): Promise<PresenceRow[]>;
  /** The lock while it lasts; null once it has expired or nobody holds it. */
  lock(workflowId: string): Promise<LockRow | null>;
  /**
   * Takes or extends the lock for `ttlSeconds` when it is free, expired or already `who`'s, or
   * always with `takeOver`. One upsert, so two tabs at once can't both win a free lock. Returns
   * the lock as it stands afterwards.
   */
  claim(workflowId: string, who: Presence, ttlSeconds: number, takeOver: boolean): Promise<LockRow>;
  /** Ends `who`'s presence and lets go of the lock if it holds it. */
  leave(workflowId: string, principal: string): Promise<void>;
  /**
   * Clears the take-over notice for `principal` once its tab has been told, so it shows once,
   * not on every heartbeat while the new holder keeps the lock. True when there was one to clear.
   */
  acknowledge(workflowId: string, principal: string): Promise<boolean>;
  /** Lets go of the lock if `principal` holds it. */
  release(workflowId: string, principal: string): Promise<void>;
}

interface RawLock {
  readonly holder: string;
  readonly holder_label: string;
  readonly expires_at: Date;
  readonly taken_from: string | null;
}

const toLock = (r: RawLock): LockRow => ({
  holder: r.holder,
  holderLabel: r.holder_label,
  expiresAt: r.expires_at,
  takenFrom: r.taken_from,
});

export function createBuilderPresenceRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): BuilderPresenceRepository {
  const ws = scope.workspaceId;
  const release = async (workflowId: string, principal: string): Promise<void> => {
    await db
      .deleteFrom('builder_locks')
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('holder', '=', principal)
      .execute();
  };
  return {
    async touch(workflowId, who, editing) {
      await db
        .insertInto('builder_presence')
        .values({
          workspace_id: ws,
          workflow_id: workflowId,
          principal: who.principal,
          label: who.label,
          editing,
        })
        .onConflict((oc) =>
          oc.columns(['workspace_id', 'workflow_id', 'principal']).doUpdateSet({
            label: who.label,
            editing,
            seen_at: sql<Date>`now()`,
          }),
        )
        .execute();
    },
    async live(workflowId, windowSeconds) {
      const rows = await db
        .selectFrom('builder_presence')
        .select(['principal', 'label', 'editing', 'seen_at'])
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('seen_at', '>', sql<Date>`now() - make_interval(secs => ${windowSeconds})`)
        .orderBy('label')
        .orderBy('principal')
        .limit(LIVE_LIMIT)
        .execute();
      return rows.map((r) => ({
        principal: r.principal,
        label: r.label,
        editing: r.editing,
        seenAt: r.seen_at,
      }));
    },
    async lock(workflowId) {
      const row = await db
        .selectFrom('builder_locks')
        .select(['holder', 'holder_label', 'expires_at', 'taken_from'])
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return row === undefined ? null : toLock(row);
    },
    async claim(workflowId, who, ttlSeconds, takeOver) {
      // Twice at most: the holder may let go between a refused upsert and the read after it.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const claimed = await sql<RawLock>`
          INSERT INTO builder_locks AS l (workspace_id, workflow_id, holder, holder_label, expires_at)
          VALUES (${ws}, ${workflowId}, ${who.principal}, ${who.label},
                  now() + make_interval(secs => ${ttlSeconds}))
          ON CONFLICT (workspace_id, workflow_id) DO UPDATE SET
            holder = EXCLUDED.holder,
            holder_label = EXCLUDED.holder_label,
            expires_at = EXCLUDED.expires_at,
            -- Kept only while the holder extends its own live lock; a lock that lapsed and is
            -- claimed again starts clean, even by the same holder.
            taken_from = CASE
              WHEN l.expires_at <= now() THEN NULL
              WHEN l.holder = EXCLUDED.holder THEN l.taken_from
              ELSE l.holder
            END,
            updated_at = now()
          WHERE l.holder = EXCLUDED.holder OR l.expires_at <= now() OR ${takeOver}
          RETURNING holder, holder_label, expires_at, taken_from`.execute(db);
        const row = claimed.rows[0];
        if (row !== undefined) return toLock(row);
        // Someone else holds a live lock: answer it as it is.
        const held = await db
          .selectFrom('builder_locks')
          .select(['holder', 'holder_label', 'expires_at', 'taken_from'])
          .where('workspace_id', '=', ws)
          .where('workflow_id', '=', workflowId)
          .executeTakeFirst();
        if (held !== undefined) return toLock(held);
      }
      throw new Error(`builder lock of ${workflowId} changed hands twice during one claim`);
    },
    async leave(workflowId, principal) {
      // The lock row before the presence row, the order a claim takes them, so the two can't deadlock.
      await release(workflowId, principal);
      await db
        .deleteFrom('builder_presence')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('principal', '=', principal)
        .execute();
    },
    async acknowledge(workflowId, principal) {
      const res = await db
        .updateTable('builder_locks')
        .set({ taken_from: null })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('taken_from', '=', principal)
        .executeTakeFirst();
      return res.numUpdatedRows > 0n;
    },
    release,
  };
}
