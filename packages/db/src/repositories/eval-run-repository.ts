import { sql, type Kysely } from 'kysely';
import type { Database, EvalRunState } from '../schema/tables.js';
import { createdKey, emitKey, toPageKey, type PageKey } from './page-key.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type { EvalRunState } from '../schema/tables.js';

/** An eval run of one suite version (REQ-283 part two). */
export interface EvalRun {
  readonly id: string;
  readonly suiteName: string;
  readonly suiteVersion: number;
  readonly model: string | null;
  readonly state: EvalRunState;
  readonly casesTotal: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  /** The schedule occurrence it fired for (REQ-500); null when started by hand. */
  readonly scheduledFor: Date | null;
  /** The gateway route it calls instead of a model (REQ-500 part three); null for none. */
  readonly route: string | null;
  /** The route version it calls; null until the first answer pins one. */
  readonly routeVersion: number | null;
}

/** One case's stored result. */
export interface EvalResult {
  readonly caseIndex: number;
  readonly caseId: string;
  readonly outcome: 'pass' | 'fail' | 'error';
  /** The answer that validated; null when none did. */
  readonly output: unknown;
  readonly mismatched: readonly string[];
  readonly errorCode: string | null;
  readonly modelReturned: string | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** Micro-dollars as digits; null when the model has no price. */
  readonly costMicros: string | null;
  readonly latencyMs: number | null;
}

export interface NewEvalRun {
  readonly id: string;
  readonly suiteName: string;
  readonly suiteVersion: number;
  readonly model: string | null;
  readonly casesTotal: number;
  /** A routed run has no model: the route picks it. */
  readonly route?: string;
  readonly routeVersion?: number;
}

const EVAL_RUN_KEY_ID = /^[\s\S]{1,64}$/;

/** A decoded eval-runs cursor's parts, or null when they aren't a key this list emits. */
export const toEvalRunPageKey = (createdAt: string, id: string): PageKey | null =>
  toPageKey(createdAt, id, EVAL_RUN_KEY_ID);

export interface EvalRunPage {
  readonly runs: EvalRun[];
  /** Null on the last page. */
  readonly next: PageKey | null;
}

export interface EvalRunRepository {
  /**
   * Serializes run starts in the workspace for the rest of the transaction, so the active count
   * read before a start can't change before it commits.
   */
  lock(): Promise<void>;
  /** Runs `queued` or `running` in the workspace. */
  countActive(): Promise<number>;
  insert(run: NewEvalRun, by: string | null): Promise<EvalRun>;
  /** Newest first by (created_at, id), at most `limit`, optionally one suite's, after `after`. */
  listPage(limit: number, suiteName?: string, after?: PageKey): Promise<EvalRunPage>;
  get(id: string): Promise<EvalRun | null>;
  /** In case order. */
  results(id: string): Promise<EvalResult[]>;
  /** Moves a queued or running run to cancelled; null when it is unknown or already finished. */
  cancel(id: string): Promise<EvalRun | null>;
}

const RUN = [
  'id',
  'suite_name',
  'suite_version',
  'model',
  'state',
  'cases_total',
  'error_code',
  'error_message',
  'created_by',
  'created_at',
  'started_at',
  'finished_at',
  'scheduled_for',
  'route',
  'route_version',
] as const;

interface RunRow {
  id: string;
  suite_name: string;
  suite_version: number;
  model: string | null;
  state: EvalRunState;
  cases_total: number;
  error_code: string | null;
  error_message: string | null;
  created_by: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  scheduled_for: Date | null;
  route: string | null;
  route_version: number | null;
}

const toRun = (r: RunRow): EvalRun => ({
  id: r.id,
  suiteName: r.suite_name,
  suiteVersion: r.suite_version,
  model: r.model,
  state: r.state,
  casesTotal: r.cases_total,
  errorCode: r.error_code,
  errorMessage: r.error_message,
  createdBy: r.created_by,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  scheduledFor: r.scheduled_for,
  route: r.route,
  routeVersion: r.route_version,
});

/** The api's eval runs; the worker's claim and result writes are part two (b). */
export function createEvalRunRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): EvalRunRepository {
  const ws = scope.workspaceId;
  const runs = () => db.selectFrom('eval_runs').where('workspace_id', '=', ws);
  return {
    async lock() {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.eval_runs:${ws}`}, 0))`.execute(
        db,
      );
    },

    async countActive() {
      const row = await runs()
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('state', 'in', ['queued', 'running'])
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async insert(run, by) {
      const row = await db
        .insertInto('eval_runs')
        .values({
          id: run.id,
          workspace_id: ws,
          suite_name: run.suiteName,
          suite_version: run.suiteVersion,
          model: run.model,
          cases_total: run.casesTotal,
          created_by: by,
          ...(run.route === undefined ? {} : { route: run.route }),
          ...(run.routeVersion === undefined ? {} : { route_version: run.routeVersion }),
        })
        .returning(RUN)
        .executeTakeFirstOrThrow();
      return toRun(row);
    },

    async listPage(limit, suiteName, after) {
      let q = runs()
        .select([...RUN, createdKey('created_at').as('created_key')])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        // One extra row says whether another page exists.
        .limit(limit + 1);
      if (suiteName !== undefined) q = q.where('suite_name', '=', suiteName);
      if (after !== undefined)
        q = q.where(
          sql<boolean>`(created_at, id) < (${after.createdAt}::timestamptz, ${after.id})`,
        );
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        runs: page.map(toRun),
        next:
          rows.length > limit && last !== undefined
            ? emitKey(last.created_key, last.id, EVAL_RUN_KEY_ID, 'eval_runs')
            : null,
      };
    },

    async get(id) {
      const row = await runs().select(RUN).where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toRun(row);
    },

    async results(id) {
      const rows = await db
        .selectFrom('eval_results')
        .select([
          'case_index',
          'case_id',
          'outcome',
          'output',
          'mismatched',
          'error_code',
          'model_returned',
          'prompt_tokens',
          'completion_tokens',
          sql<string | null>`cost_micros::text`.as('cost_micros'),
          'latency_ms',
        ])
        .where('workspace_id', '=', ws)
        .where('run_id', '=', id)
        .orderBy('case_index')
        .execute();
      return rows.map((r) => ({
        caseIndex: r.case_index,
        caseId: r.case_id,
        outcome: r.outcome,
        output: r.output,
        mismatched: r.mismatched,
        errorCode: r.error_code,
        modelReturned: r.model_returned,
        promptTokens: r.prompt_tokens,
        completionTokens: r.completion_tokens,
        costMicros: r.cost_micros,
        latencyMs: r.latency_ms,
      }));
    },

    async cancel(id) {
      // Clearing the lease fences the worker out: its next result or heartbeat names an owner
      // the row no longer has.
      const row = await db
        .updateTable('eval_runs')
        .set({
          state: 'cancelled',
          finished_at: sql<Date>`now()`,
          lease_owner: null,
          lease_expires_at: null,
        })
        .where('workspace_id', '=', ws)
        .where('id', '=', id)
        .where('state', 'in', ['queued', 'running'])
        .returning(RUN)
        .executeTakeFirst();
      return row === undefined ? null : toRun(row);
    },
  };
}
