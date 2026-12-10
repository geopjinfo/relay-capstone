import { sql, type Kysely } from 'kysely';
import { DatabaseFailureError } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import { WORKSPACE_SETTING } from './workspace-session.js';

/** A transaction ran past its hold cap (REQ-746): it was cancelled and rolled back, never committed. */
export class HoldCapExceededError extends DatabaseFailureError {
  override readonly name = 'HoldCapExceededError';
  override readonly code = 'hold_cap_exceeded';
  constructor(capMs: number, options?: ErrorOptions) {
    super(`the transaction held its connection past the ${String(capMs)} ms hold cap`, options);
  }
}

export interface HoldCap {
  /** The cap it was armed with, for the error it ends in. */
  readonly ms: number;
  /** True once the cap fired; the unit of work then rolls back whatever fn returned. */
  readonly expired: boolean;
  /** Stops the timer and waits out a cancel already sent, so it can't reach the next borrower. */
  disarm(): Promise<void>;
}

/** Arms one transaction's cap: on expiry, marks it expired and runs `cancel` once. */
export function armHoldCap(
  ms: number,
  cancel: () => Promise<void>,
  onCancelError?: (err: unknown) => void,
): HoldCap {
  let expired = false;
  let inFlight: Promise<void> | null = null;
  const timer = setTimeout(() => {
    expired = true;
    inFlight = cancel().catch((err: unknown) => onCancelError?.(err));
  }, ms);
  // A pending cap must not keep a draining process alive.
  timer.unref();
  return {
    ms,
    get expired() {
      return expired;
    },
    async disarm() {
      clearTimeout(timer);
      if (inFlight !== null) await inFlight;
    },
  };
}

/** The backend and its transaction start, read in the transaction; sets the workspace too. */
export async function backendOf(
  trx: Kysely<Database>,
  workspaceId: string | undefined,
): Promise<{ pid: number; xactStart: string }> {
  // Epoch as numeric text keeps the microseconds a JS Date would drop.
  const res = await sql<{ pid: number; xact_start: string }>`
    SELECT pg_backend_pid() AS pid, extract(epoch FROM now())::text AS xact_start
    ${workspaceId === undefined ? sql`` : sql`, set_config(${WORKSPACE_SETTING}, ${workspaceId}, true)`}
  `.execute(trx);
  const row = res.rows[0];
  if (row === undefined) throw new Error('pg_backend_pid() returned no row');
  return { pid: row.pid, xactStart: row.xact_start };
}

/** Cancels pid's statement only while it is still in the same transaction, never a later borrower's. */
export async function cancelHeldBackend(
  db: Kysely<Database>,
  pid: number,
  xactStart: string,
): Promise<void> {
  await sql`
    SELECT pg_cancel_backend(pid) FROM pg_stat_activity
    WHERE pid = ${pid} AND extract(epoch FROM xact_start) = ${xactStart}::numeric
  `.execute(db);
}
