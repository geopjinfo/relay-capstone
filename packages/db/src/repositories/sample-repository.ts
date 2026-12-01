import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type SampleKind = 'trigger' | 'pin';

/** A sample without its data, for lists. */
export interface SampleSummary {
  readonly id: string;
  readonly kind: SampleKind;
  readonly nodeId: string | null;
  readonly name: string;
  readonly containsPersonalData: boolean;
  readonly sourceRunId: string | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly expiresAt: Date;
}

export interface SampleRow extends SampleSummary {
  /** As stored; never logged. */
  readonly data: unknown;
}

export interface NewSample {
  readonly id: string;
  readonly name: string;
  readonly data: unknown;
  readonly containsPersonalData: boolean;
  readonly sourceRunId: string | null;
  readonly createdBy: string | null;
}

/** Builder test data (REQ-334). Every read skips rows past `expires_at`. */
export interface SampleRepository {
  list(workflowId: string): Promise<SampleSummary[]>;
  /** Live rows, for the per-workflow cap. */
  count(workflowId: string): Promise<number>;
  get(workflowId: string, id: string): Promise<SampleRow | null>;
  create(workflowId: string, sample: NewSample, ttlDays: number): Promise<SampleRow>;
  /** Replaces a live sample's name, data and flag and restarts its TTL; null if there is none. */
  update(
    workflowId: string,
    id: string,
    change: Pick<NewSample, 'name' | 'data' | 'containsPersonalData'>,
    ttlDays: number,
  ): Promise<SampleRow | null>;
  /** The step's one pin, created or replaced (an expired one is replaced too). */
  putPin(
    workflowId: string,
    nodeId: string,
    pin: Pick<NewSample, 'id' | 'data' | 'createdBy'>,
    ttlDays: number,
  ): Promise<SampleRow>;
  /** Deletes a live trigger sample; false for a pin, an expired row or none. */
  remove(workflowId: string, id: string): Promise<boolean>;
  removePin(workflowId: string, nodeId: string): Promise<boolean>;
  /** Deletes the workflow's expired rows; called on writes so the table doesn't keep them. */
  purgeExpired(workflowId: string): Promise<number>;
}

const SUMMARY = [
  'id',
  'kind',
  'node_id',
  'name',
  'contains_personal_data',
  'source_run_id',
  'created_by',
  'created_at',
  'updated_at',
  'expires_at',
] as const;
const FULL = [...SUMMARY, 'data'] as const;

interface RawSummary {
  readonly id: string;
  readonly kind: SampleKind;
  readonly node_id: string | null;
  readonly name: string;
  readonly contains_personal_data: boolean;
  readonly source_run_id: string | null;
  readonly created_by: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly expires_at: Date;
}

const toSummary = (r: RawSummary): SampleSummary => ({
  id: r.id,
  kind: r.kind,
  nodeId: r.node_id,
  name: r.name,
  containsPersonalData: r.contains_personal_data,
  sourceRunId: r.source_run_id,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  expiresAt: r.expires_at,
});
const toRow = (r: RawSummary & { readonly data: unknown }): SampleRow => ({
  ...toSummary(r),
  data: r.data,
});

const expiry = (ttlDays: number) => sql<Date>`now() + make_interval(days => ${ttlDays})`;

export function createSampleRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): SampleRepository {
  const ws = scope.workspaceId;
  const live = (workflowId: string) =>
    db
      .selectFrom('workflow_samples')
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('expires_at', '>', sql<Date>`now()`);
  const own = (workflowId: string) =>
    db
      .deleteFrom('workflow_samples')
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId);
  return {
    async list(workflowId) {
      const rows = await live(workflowId)
        .select(SUMMARY)
        .orderBy('kind', 'desc')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      return rows.map(toSummary);
    },
    async count(workflowId) {
      const row = await live(workflowId)
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },
    async get(workflowId, id) {
      const row = await live(workflowId).select(FULL).where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async create(workflowId, s, ttlDays) {
      const row = await db
        .insertInto('workflow_samples')
        .values({
          workspace_id: ws,
          workflow_id: workflowId,
          id: s.id,
          kind: 'trigger',
          node_id: null,
          name: s.name,
          data: JSON.stringify(s.data),
          contains_personal_data: s.containsPersonalData,
          source_run_id: s.sourceRunId,
          created_by: s.createdBy,
          expires_at: expiry(ttlDays),
        })
        .returning(FULL)
        .executeTakeFirstOrThrow();
      return toRow(row);
    },
    async update(workflowId, id, change, ttlDays) {
      const row = await db
        .updateTable('workflow_samples')
        .set({
          name: change.name,
          data: JSON.stringify(change.data),
          contains_personal_data: change.containsPersonalData,
          updated_at: sql<Date>`now()`,
          expires_at: expiry(ttlDays),
        })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('id', '=', id)
        .where('kind', '=', 'trigger')
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(FULL)
        .executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async putPin(workflowId, nodeId, pin, ttlDays) {
      const data = JSON.stringify(pin.data);
      const row = await db
        .insertInto('workflow_samples')
        .values({
          workspace_id: ws,
          workflow_id: workflowId,
          id: pin.id,
          kind: 'pin',
          node_id: nodeId,
          name: nodeId.slice(0, 120),
          data,
          // A pin is an example output someone typed or kept from a simulation.
          contains_personal_data: true,
          source_run_id: null,
          created_by: pin.createdBy,
          expires_at: expiry(ttlDays),
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'workflow_id', 'node_id'])
            .where('kind', '=', 'pin')
            .doUpdateSet({
              data,
              updated_at: sql<Date>`now()`,
              expires_at: expiry(ttlDays),
            }),
        )
        .returning(FULL)
        .executeTakeFirstOrThrow();
      return toRow(row);
    },
    async remove(workflowId, id) {
      // Trigger samples only: a pin goes through removePin, as PUT on this path refuses one.
      const res = await own(workflowId)
        .where('id', '=', id)
        .where('kind', '=', 'trigger')
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
    async removePin(workflowId, nodeId) {
      const res = await own(workflowId)
        .where('kind', '=', 'pin')
        .where('node_id', '=', nodeId)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
    async purgeExpired(workflowId) {
      const res = await own(workflowId)
        .where('expires_at', '<=', sql<Date>`now()`)
        .executeTakeFirst();
      return Number(res.numDeletedRows);
    },
  };
}
