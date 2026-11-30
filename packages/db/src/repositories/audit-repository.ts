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
 * Seals every audit row whose transaction ended before this snapshot began (REQ-215). The batch
 * is [last seal's tx_to, snapshot xmin): every transaction below xmin has committed or aborted,
 * so no row can join a sealed range later, and writers never wait on the sealer.
 */
export async function sealAuditEvents(db: Kysely<Database>): Promise<SealOutcome> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const lock = await sql<{
        ok: boolean;
      }>`SELECT pg_try_advisory_xact_lock(${SEALER_LOCK}) AS ok`.execute(trx);
      if (lock.rows[0]?.ok !== true) return { ran: false, seals: 0, events: 0 };
      const bounds = await sql<{ from: string; to: string }>`
        SELECT coalesce((SELECT max(tx_to) FROM audit_seals), '0'::xid8)::text AS "from",
               pg_snapshot_xmin(pg_current_snapshot())::text AS "to"`.execute(trx);
      const range = bounds.rows[0];
      if (range === undefined || BigInt(range.from) >= BigInt(range.to)) {
        return { ran: true, seals: 0, events: 0 };
      }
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
          .select(['seq', 'hash'])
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
            tx_from: range.from,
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
