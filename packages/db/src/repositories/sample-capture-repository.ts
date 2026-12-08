import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A capture session (REQ-336) as its owner sees it; the token itself is never stored. */
export interface SampleCaptureRow {
  readonly id: string;
  readonly name: string;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
  /** The sample the capture wrote, once it has. */
  readonly sampleId: string | null;
}

export interface NewSampleCapture {
  readonly id: string;
  /** SHA-256 of the URL's token. */
  readonly tokenHash: Buffer;
  readonly name: string;
  readonly createdBy: string | null;
}

/** What spending a token tells the caller: whose capture it was and what to call the sample. */
export interface SpentCapture {
  readonly workflowId: string;
  readonly id: string;
  readonly name: string;
  readonly createdBy: string | null;
}

export interface SampleCaptureRepository {
  create(
    workflowId: string,
    capture: NewSampleCapture,
    ttlSeconds: number,
  ): Promise<SampleCaptureRow>;
  get(workflowId: string, id: string): Promise<SampleCaptureRow | null>;
  /**
   * Marks a live, unspent session as used by `sampleId` in one UPDATE, so of two requests at once
   * only one gets a row back. Null for an unknown, spent or expired token.
   */
  spend(tokenHash: Buffer, sampleId: string): Promise<SpentCapture | null>;
  /** Deletes the workflow's sessions that expired over `graceSeconds` ago. */
  purgeExpired(workflowId: string, graceSeconds: number): Promise<number>;
}

const COLUMNS = [
  'id',
  'name',
  'created_by',
  'created_at',
  'expires_at',
  'used_at',
  'sample_id',
] as const;

interface Raw {
  readonly id: string;
  readonly name: string;
  readonly created_by: string | null;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly used_at: Date | null;
  readonly sample_id: string | null;
}

const toRow = (r: Raw): SampleCaptureRow => ({
  id: r.id,
  name: r.name,
  createdBy: r.created_by,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  usedAt: r.used_at,
  sampleId: r.sample_id,
});

export function createSampleCaptureRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): SampleCaptureRepository {
  const ws = scope.workspaceId;
  return {
    async create(workflowId, c, ttlSeconds) {
      const row = await db
        .insertInto('sample_captures')
        .values({
          workspace_id: ws,
          workflow_id: workflowId,
          id: c.id,
          token_hash: c.tokenHash,
          name: c.name,
          created_by: c.createdBy,
          expires_at: sql<Date>`now() + make_interval(secs => ${ttlSeconds})`,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return toRow(row);
    },
    async get(workflowId, id) {
      const row = await db
        .selectFrom('sample_captures')
        .select(COLUMNS)
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async spend(tokenHash, sampleId) {
      const row = await db
        .updateTable('sample_captures')
        .set({ used_at: sql<Date>`now()`, sample_id: sampleId })
        .where('workspace_id', '=', ws)
        .where('token_hash', '=', tokenHash)
        .where('used_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(['workflow_id', 'id', 'name', 'created_by'])
        .executeTakeFirst();
      return row === undefined
        ? null
        : { workflowId: row.workflow_id, id: row.id, name: row.name, createdBy: row.created_by };
    },
    async purgeExpired(workflowId, graceSeconds) {
      const res = await db
        .deleteFrom('sample_captures')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('expires_at', '<', sql<Date>`now() - make_interval(secs => ${graceSeconds})`)
        .executeTakeFirst();
      return Number(res.numDeletedRows);
    },
  };
}
