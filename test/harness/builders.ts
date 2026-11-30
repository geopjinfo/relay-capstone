import { randomUUID } from 'node:crypto';
import type pg from 'pg';

// Rows for integration tests. Tests state only the fields they care about (SAD 13).

const MINIMAL_DEFINITION = {
  id: 'wf_test',
  name: 'Test workflow',
  trigger: { type: 'manual' },
  entry: 'done',
  limits: { max_steps: 5 },
  nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
};

export function newRunId(): string {
  return `run_${randomUUID()}`;
}

export async function insertWorkflow(
  db: pg.Pool,
  overrides: { id?: string; status?: 'draft' | 'published'; workspaceId?: string } = {},
): Promise<string> {
  const id = overrides.id ?? `wf_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  // A published workflow serves its definition as version 1 (REQ-220).
  await db.query(
    `WITH w AS (
       INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                              workspace_id)
       VALUES ($1, $2, $3, $4, CASE WHEN $3 = 'published' THEN now() END,
               CASE WHEN $3 = 'published' THEN 1 END, $5)
       RETURNING id, workspace_id, definition, status)
     INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     SELECT workspace_id, id, 1, definition FROM w WHERE status = 'published'`,
    [
      id,
      'Test workflow',
      overrides.status ?? 'published',
      { ...MINIMAL_DEFINITION, id },
      overrides.workspaceId ?? 'ws_default',
    ],
  );
  return id;
}

export interface QueuedRunOptions {
  readonly workflowId: string;
  readonly input?: Record<string, unknown>;
  /** Milliseconds from the database's now(); negative makes the job due earlier. */
  readonly runAtOffsetMs?: number;
}

/** A queued run and its ready job, written together as the trigger does (SAD 9a). */
export async function insertQueuedRun(db: pg.Pool, opts: QueuedRunOptions): Promise<string> {
  const id = newRunId();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', $3, $4 FROM workflows w WHERE w.id = $2`,
      [id, opts.workflowId, opts.input ?? {}, randomUUID().replaceAll('-', '')],
    );
    await client.query(
      `INSERT INTO jobs (run_id, state, run_at)
       VALUES ($1, 'ready', now() + $2 * interval '1 millisecond')`,
      [id, opts.runAtOffsetMs ?? 0],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return id;
}

export interface JobRow {
  readonly state: string;
  readonly leaseOwner: string | null;
  readonly leaseVersion: number;
  readonly claims: number;
  readonly leaseLive: boolean;
}

export async function readJob(db: pg.Pool, runId: string): Promise<JobRow> {
  const res = await db.query<{
    state: string;
    lease_owner: string | null;
    lease_version: string;
    claims: number;
    lease_live: boolean;
  }>(
    `SELECT state, lease_owner, lease_version, claims,
            coalesce(lease_expires_at > now(), false) AS lease_live
       FROM jobs WHERE run_id = $1`,
    [runId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error(`no job for ${runId}`);
  return {
    state: row.state,
    leaseOwner: row.lease_owner,
    leaseVersion: Number(row.lease_version),
    claims: row.claims,
    leaseLive: row.lease_live,
  };
}

export async function readRun(
  db: pg.Pool,
  runId: string,
): Promise<{ status: string; reclaimCount: number; startedAt: Date | null }> {
  const res = await db.query<{ status: string; reclaim_count: number; started_at: Date | null }>(
    'SELECT status, reclaim_count, started_at FROM runs WHERE id = $1',
    [runId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error(`no run ${runId}`);
  return { status: row.status, reclaimCount: row.reclaim_count, startedAt: row.started_at };
}

/** Waits on the database clock, so a test never compares wall time with lease times. */
export async function waitUntilLeaseExpired(db: pg.Pool, runId: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const res = await db.query<{ expired: boolean }>(
      'SELECT lease_expires_at < now() AS expired FROM jobs WHERE run_id = $1',
      [runId],
    );
    if (res.rows[0]?.expired === true) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`lease on ${runId} never expired`);
}
