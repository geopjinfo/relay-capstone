import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type {
  AuditActorTypeColumn,
  AuditAreaColumn,
  AuditChannelColumn,
  AuditOutcomeColumn,
  Database,
} from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';
import { setWorkspace } from '../datasource/workspace-session.js';

export type AuditActorType = AuditActorTypeColumn;
export type AuditChannel = AuditChannelColumn;
export type AuditArea = AuditAreaColumn;
export type AuditOutcome = AuditOutcomeColumn;

/** One audited action (REQ-215). The summary is already redacted: never a secret or a body. */
export interface NewAuditEvent {
  readonly actorType: AuditActorType;
  /** The user or key id; null for the demo token and the system. */
  readonly actorId: string | null;
  readonly channel: AuditChannel;
  readonly area: AuditArea;
  readonly action: string;
  readonly targetType: string | null;
  readonly targetId: string | null;
  readonly outcome: AuditOutcome;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly requestId: string | null;
  readonly traceId: string | null;
}

export interface AuditRepository {
  /** Appends in the caller's transaction, last, after its D-067 locks (REQ-215). */
  append(event: NewAuditEvent): Promise<void>;
}

/**
 * The api's writer: rows go to its workspace (REQ-210). With no scope, the CLI and the seeder
 * write to the default workspace, the only one v2 serves.
 */
export function createAuditRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): AuditRepository {
  return {
    async append(e) {
      await db
        .insertInto('audit_events')
        .values({
          workspace_id: scope.workspaceId,
          actor_type: e.actorType,
          actor_id: e.actorId,
          channel: e.channel,
          area: e.area,
          action: e.action,
          target_type: e.targetType,
          target_id: e.targetId,
          outcome: e.outcome,
          summary: JSON.stringify(e.summary),
          request_id: e.requestId,
          trace_id: e.traceId,
        })
        .execute();
    },
  };
}

/**
 * An action that is audited at most once per target. Each one listed has a partial index on
 * `audit_events` (0212 for a gateway key revoke), so its lookup never reads the whole trail.
 */
export interface AuditOnceTarget {
  readonly action: 'ai_gateway_key_revoked';
  readonly targetType: 'ai_gateway_key';
  readonly targetId: string;
}

export interface AuditOnceRepository {
  /**
   * Locks the target until the caller's transaction ends, then says whether the workspace keeps a
   * row for it, however old (REQ-423). A second caller waits on the lock, so it sees the first
   * one's row once that commits, and two retries can't both append.
   */
  lockKept(target: AuditOnceTarget): Promise<boolean>;
}

/** Needs the caller's transaction: outside one the lock ends with the statement. */
export function createAuditOnceRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): AuditOnceRepository {
  return {
    async lockKept(t) {
      const ws = scope.workspaceId;
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.audit_once:${ws}:${t.action}:${t.targetId}`}, 0))`.execute(
        db,
      );
      const kept = await db
        .selectFrom('audit_events')
        .select('id')
        .where('workspace_id', '=', ws)
        .where('action', '=', t.action)
        .where('target_type', '=', t.targetType)
        .where('target_id', '=', t.targetId)
        .limit(1)
        .executeTakeFirst();
      return kept !== undefined;
    },
  };
}

/** The columns a seal hashes, each as Postgres renders it as text, so the hash never drifts. */
export interface SealedAuditRow {
  readonly id: string;
  readonly occurred_at: string;
  readonly tx_id: string;
  readonly workspace_id: string;
  readonly actor_type: string;
  readonly actor_id: string | null;
  readonly channel: string;
  readonly area: string;
  readonly action: string;
  readonly target_type: string | null;
  readonly target_id: string | null;
  readonly outcome: string;
  readonly summary: string;
  readonly request_id: string | null;
  readonly trace_id: string | null;
}

/**
 * The chain link (REQ-215): SHA-256 over the previous seal's hash, then one JSON array per row in
 * id order, newline-terminated. The audit API's verify (REQ-215b) recomputes the same bytes.
 */
export function auditSealHash(prev: Buffer | null, rows: readonly SealedAuditRow[]): Buffer {
  const h = createHash('sha256');
  if (prev !== null) h.update(prev);
  for (const r of rows) {
    const fields = [
      r.id,
      r.occurred_at,
      r.tx_id,
      r.workspace_id,
      r.actor_type,
      r.actor_id,
      r.channel,
      r.area,
      r.action,
      r.target_type,
      r.target_id,
      r.outcome,
      r.summary,
      r.request_id,
      r.trace_id,
    ];
    h.update(`${JSON.stringify(fields)}\n`, 'utf8');
  }
  return h.digest();
}

/** Selects a row the way the hash reads it: UTC microseconds, jsonb's canonical text. */
export const sealedRowColumns = sql<SealedAuditRow>`
  id::text AS id,
  to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
  tx_id::text AS tx_id, workspace_id, actor_type, actor_id, channel, area, action, target_type,
  target_id, outcome, summary::text AS summary, request_id, trace_id`;

export interface SealOutcome {
  /** False when another sealer held the lock; nothing was read. */
  readonly ran: boolean;
  readonly seals: number;
  readonly events: number;
}

// One sealer at a time across every worker; any constant works, it only has to be shared.
const SEALER_LOCK = 7_261_215;

/**
 * About the most rows one pass reads, so catching up after a long stall stays a bounded batch;
 * a pass can go over by the rest of one transaction's rows, which are never split.
 */
export const SEAL_BATCH_MAX = 10_000;

/** The pass lost a race with another sealer that committed under its snapshot; nothing was written. */
function lostRace(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  return err.code === '23505' || err.code === '40001';
}

/**
 * Seals every audit row whose transaction ended before this snapshot began (REQ-215). The batch
 * is [last seal's tx_to, snapshot xmin): every transaction below xmin has committed or aborted,
 * so no row can join a sealed range later, and writers never wait on the sealer. A batch of more
 * than SEAL_BATCH_MAX rows ends at a transaction boundary, and the next pass takes the rest.
 * Each workspace's seal starts where its previous one ended, so its chain covers one contiguous
 * range of transactions and a verifier needs no other workspace's seals.
 */
export async function sealAuditEvents(db: Kysely<Database>): Promise<SealOutcome> {
  try {
    return await sealPass(db);
  } catch (err) {
    // The snapshot is taken as the lock statement starts, so a sealer that committed between the
    // two leaves this pass a stale head; the key or serialization check refuses it. Next pass.
    if (lostRace(err)) return { ran: false, seals: 0, events: 0 };
    throw err;
  }
}

async function sealPass(db: Kysely<Database>): Promise<SealOutcome> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const lock = await sql<{
        ok: boolean;
      }>`SELECT pg_try_advisory_xact_lock(${SEALER_LOCK}) AS ok`.execute(trx);
      if (lock.rows[0]?.ok !== true) return { ran: false, seals: 0, events: 0 };
      // The seal chain covers every workspace's events, so the pass acts across them (REQ-714).
      await setWorkspace(trx, '*');
      const bounds = await sql<{ from: string; to: string }>`
        SELECT coalesce((SELECT max(tx_to) FROM audit_seals), '0'::xid8)::text AS "from",
               pg_snapshot_xmin(pg_current_snapshot())::text AS "to"`.execute(trx);
      const bounded = bounds.rows[0];
      if (bounded === undefined || BigInt(bounded.from) >= BigInt(bounded.to)) {
        return { ran: true, seals: 0, events: 0 };
      }
      // Past the cap, end after the whole transaction of the cap's last row: a transaction's
      // rows never split across batches, and the batch is never empty, so the watermark moves.
      const cap = await sql<{ tx: string | null }>`
        SELECT min(tx_id)::text AS tx FROM audit_events
        WHERE tx_id < ${bounded.to}::xid8 AND tx_id > (
          SELECT tx_id FROM audit_events
          WHERE tx_id >= ${bounded.from}::xid8 AND tx_id < ${bounded.to}::xid8
          ORDER BY tx_id OFFSET ${SEAL_BATCH_MAX - 1} LIMIT 1)`.execute(trx);
      const capped = cap.rows[0]?.tx ?? null;
      const range = capped === null ? bounded : { from: bounded.from, to: capped };
      const rows = await sql<SealedAuditRow>`
        SELECT ${sealedRowColumns} FROM audit_events
        WHERE tx_id >= ${range.from}::xid8 AND tx_id < ${range.to}::xid8
        ORDER BY workspace_id, id`.execute(trx);
      const byWorkspace = new Map<string, SealedAuditRow[]>();
      for (const row of rows.rows) {
        const list = byWorkspace.get(row.workspace_id) ?? [];
        list.push(row);
        byWorkspace.set(row.workspace_id, list);
      }
      let seals = 0;
      for (const [workspaceId, list] of byWorkspace) {
        const last = await trx
          .selectFrom('audit_seals')
          .select(['seq', 'hash', 'tx_to'])
          .where('workspace_id', '=', workspaceId)
          .orderBy('seq', 'desc')
          .limit(1)
          .executeTakeFirst();
        const prev = last?.hash ?? null;
        const first = list[0];
        const end = list[list.length - 1];
        if (first === undefined || end === undefined) continue;
        await trx
          .insertInto('audit_seals')
          .values({
            workspace_id: workspaceId,
            seq: last === undefined ? 1 : (BigInt(last.seq) + 1n).toString(),
            tx_from: last?.tx_to ?? '0',
            tx_to: range.to,
            event_count: list.length,
            first_id: first.id,
            last_id: end.id,
            prev_hash: prev,
            hash: auditSealHash(prev, list),
          })
          .execute();
        seals += 1;
      }
      return { ran: true, seals, events: rows.rows.length };
    });
}

/** Creates this month's audit partition and the next `monthsAhead` (REQ-215); returns how many. */
export async function ensureAuditPartitions(
  db: Kysely<Database>,
  monthsAhead = 3,
): Promise<number> {
  const res = await sql<{
    n: number;
  }>`SELECT relay_audit_ensure_partitions(${monthsAhead}::integer) AS n`.execute(db);
  return res.rows[0]?.n ?? 0;
}
