import { sql, type Kysely } from 'kysely';
import { RUN_STATUSES, type RunStatus } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import { RepositoryError } from '../errors.js';

/**
 * A place in the change feed (REQ-235, D-335): the writing transaction's id, then the row id.
 * Both are 64-bit, so they stay decimal strings.
 */
export interface RunEventPosition {
  readonly xactId: string;
  readonly eventId: string;
}

/** The feed's start: before every event. */
export const FEED_START: RunEventPosition = { xactId: '0', eventId: '0' };

/** One run status change, written by the trigger on `runs` in the transaction that made it. */
export interface RunEvent {
  readonly position: RunEventPosition;
  readonly workspaceId: string;
  readonly runId: string;
  readonly workflowId: string;
  /** 1 for the run's insert, then one more per change: orders one run's events. */
  readonly seq: number;
  readonly fromStatus: RunStatus | null;
  readonly toStatus: RunStatus;
  readonly currentNodeId: string | null;
  readonly errorCode: string | null;
  readonly createdAt: Date;
}

/**
 * Reads the run_events outbox through SECURITY DEFINER functions, so the api reads every
 * workspace's events without row-level security and can't write them.
 */
export interface RunEventRepository {
  /** Up to `limit` events after `position`, oldest first, from finished transactions only. */
  after(position: RunEventPosition, limit: number): Promise<RunEvent[]>;
  /**
   * Like `after`, but only the workspace the transaction set in `relay.workspace_id`, and none
   * when it set nothing: the read for a request (SSE replay), never for the relay.
   */
  afterInWorkspace(position: RunEventPosition, limit: number): Promise<RunEvent[]>;
  /** Whether `position` is an event of the transaction's workspace that retention still keeps. */
  existsInWorkspace(position: RunEventPosition): Promise<boolean>;
  /** The newest position a reader could have reached now. */
  head(): Promise<RunEventPosition>;
  /** Inserts a missing consumer cursor at the head. Existing cursors are left alone. */
  initializeCursor(name: string): Promise<void>;
  /**
   * In a transaction: the named consumer's stored position, locked until commit, created at
   * the head on first use. Null while another transaction holds it, so two api processes
   * never consume the same events. Throws when the cursor is ahead of the server's transaction
   * counter (a logical restore onto a new cluster), where every new event would sort behind it.
   */
  lockCursor(name: string): Promise<RunEventPosition | null>;
  /** In the same transaction as `lockCursor`: moves the named consumer to `position`. */
  saveCursor(name: string, position: RunEventPosition): Promise<void>;
  /**
   * Seconds since the oldest event after `position` was written, whether or not the watermark
   * lets a reader take it yet; 0 when there is none. A stalled feed shows as growing lag.
   */
  backlogSeconds(position: RunEventPosition): Promise<number>;
  /**
   * Deletes up to `limit` events older than the window (at least an hour) that every stored
   * cursor has passed.
   */
  purge(olderThanSeconds: number, limit: number): Promise<number>;
}

function status(value: string, column: string): RunStatus {
  const match = RUN_STATUSES.find((s) => s === value);
  if (match === undefined) {
    throw new RepositoryError('unexpected_row', `run_events.${column} is ${value}`);
  }
  return match;
}

/** A decimal string of at most 20 digits: what xid8 and bigint print as. */
const DECIMAL = /^[0-9]{1,20}$/;
function checked(position: RunEventPosition): RunEventPosition {
  if (!DECIMAL.test(position.xactId) || !DECIMAL.test(position.eventId)) {
    throw new RepositoryError('unexpected_row', 'a run event position is two decimal numbers');
  }
  return position;
}

interface EventRow {
  readonly id: string;
  readonly xact_id: string;
  readonly workspace_id: string;
  readonly run_id: string;
  readonly workflow_id: string;
  readonly seq: number;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly current_node_id: string | null;
  readonly error_code: string | null;
  readonly created_at: Date;
}

const toEvent = (r: EventRow): RunEvent => ({
  position: { xactId: r.xact_id, eventId: r.id },
  workspaceId: r.workspace_id,
  runId: r.run_id,
  workflowId: r.workflow_id,
  seq: r.seq,
  fromStatus: r.from_status === null ? null : status(r.from_status, 'from_status'),
  toStatus: status(r.to_status, 'to_status'),
  currentNodeId: r.current_node_id,
  errorCode: r.error_code,
  createdAt: r.created_at,
});

export function createRunEventRepository(db: Kysely<Database>): RunEventRepository {
  const head = async (): Promise<RunEventPosition> => {
    const res = await sql<{ xact_id: string; event_id: string }>`
      SELECT xact_id::text AS xact_id, event_id::text AS event_id
        FROM relay_run_events_head()`.execute(db);
    const row = res.rows[0];
    return row === undefined ? FEED_START : { xactId: row.xact_id, eventId: row.event_id };
  };
  const initializeCursor = async (name: string): Promise<void> => {
    await sql`
      INSERT INTO run_event_cursors (name, xact_id, event_id)
      SELECT ${name}, head.xact_id, head.event_id FROM relay_run_events_head() AS head
       WHERE NOT EXISTS (SELECT 1 FROM run_event_cursors WHERE name = ${name})
      ON CONFLICT (name) DO NOTHING`.execute(db);
  };
  return {
    async after(position, limit) {
      const p = checked(position);
      const res = await sql<EventRow>`
        SELECT id::text AS id, xact_id::text AS xact_id, workspace_id, run_id, workflow_id, seq,
               from_status, to_status, current_node_id, error_code, created_at
          FROM relay_run_events_after(${p.xactId}::xid8, ${p.eventId}::bigint, ${limit})`.execute(
        db,
      );
      return res.rows.map(toEvent);
    },
    async afterInWorkspace(position, limit) {
      const p = checked(position);
      const res = await sql<EventRow>`
        SELECT id::text AS id, xact_id::text AS xact_id, workspace_id, run_id, workflow_id, seq,
               from_status, to_status, current_node_id, error_code, created_at
          FROM relay_run_events_workspace_after(${p.xactId}::xid8, ${p.eventId}::bigint, ${limit})`.execute(
        db,
      );
      return res.rows.map(toEvent);
    },
    async existsInWorkspace(position) {
      const p = checked(position);
      const res = await sql<{ found: boolean }>`
        SELECT relay_run_events_workspace_has(${p.xactId}::xid8, ${p.eventId}::bigint) AS found`.execute(
        db,
      );
      return res.rows[0]?.found === true;
    },
    head,
    initializeCursor,
    async lockCursor(name) {
      const locked = async () => {
        const res = await sql<{ xact_id: string; event_id: string; ahead: boolean }>`
          SELECT xact_id::text AS xact_id, event_id::text AS event_id,
                 xact_id > pg_current_xact_id() AS ahead
            FROM run_event_cursors WHERE name = ${name}
             FOR UPDATE SKIP LOCKED`.execute(db);
        return res.rows[0];
      };
      // Read first, so an idle poll doesn't write: only a missing cursor is inserted.
      let row = await locked();
      if (row === undefined) {
        await initializeCursor(name);
        // If another process made it first and holds it now, SKIP LOCKED returns nothing.
        row = await locked();
      }
      if (row === undefined) return null;
      if (row.ahead) {
        throw new RepositoryError(
          'unexpected_row',
          `run event cursor ${name} is ahead of this server's transaction ids; reset it (RUNBOOK)`,
        );
      }
      return { xactId: row.xact_id, eventId: row.event_id };
    },
    async saveCursor(name, position) {
      const p = checked(position);
      const res = await sql`
        UPDATE run_event_cursors
           SET xact_id = ${p.xactId}::xid8, event_id = ${p.eventId}::bigint, updated_at = now()
         WHERE name = ${name}`.execute(db);
      if (res.numAffectedRows !== 1n) {
        throw new RepositoryError('unexpected_row', `run event cursor ${name} not found`);
      }
    },
    async backlogSeconds(position) {
      const p = checked(position);
      const res = await sql<{ s: number }>`
        SELECT relay_run_events_backlog_seconds(${p.xactId}::xid8, ${p.eventId}::bigint) AS s`.execute(
        db,
      );
      return res.rows[0]?.s ?? 0;
    },
    async purge(olderThanSeconds, limit) {
      const res = await sql<{ n: number }>`
        SELECT relay_run_events_purge(${olderThanSeconds}, ${limit}) AS n`.execute(db);
      return res.rows[0]?.n ?? 0;
    },
  };
}
