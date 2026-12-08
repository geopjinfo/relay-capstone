import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { EvalCase } from './eval-suite-repository.js';

/** An eval run a worker holds the lease on, with the suite version it runs (REQ-283). */
export interface ClaimedEvalRun {
  readonly id: string;
  readonly workspaceId: string;
  readonly model: string | null;
  readonly prompt: string;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly cases: readonly EvalCase[];
  /** Case indexes that already have a result: a reclaimed run skips them. */
  readonly done: ReadonlySet<number>;
}

/** One case's result, as the worker stores it. */
export interface NewEvalResult {
  readonly caseIndex: number;
  readonly caseId: string;
  readonly outcome: 'pass' | 'fail' | 'error';
  readonly output: unknown;
  readonly mismatched: readonly string[];
  readonly errorCode: string | null;
  readonly modelReturned: string | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly costMicros: bigint | null;
  readonly latencyMs: number | null;
}

/** Micro-dollars per million tokens for a model, as ai_prices has it. */
export interface ModelPrice {
  readonly inputPerMillionMicros: bigint;
  readonly outputPerMillionMicros: bigint;
}

/**
 * The worker's side of eval runs (REQ-283 part two, D-1673), across every workspace like the
 * webhook sender. Every write after the claim is fenced on the lease owner and the `running`
 * state, so a worker whose lease lapsed, or whose run was cancelled, changes nothing.
 */
export interface EvalWorkRepository {
  /**
   * Leases the oldest queued run, or a running one whose lease lapsed, for `leaseSeconds`.
   * SKIP LOCKED, so two workers never take the same run. Null when none is due.
   */
  claim(owner: string, leaseSeconds: number): Promise<ClaimedEvalRun | null>;
  /** Extends the lease; false when it was lost or the run was cancelled. */
  heartbeat(id: string, owner: string, leaseSeconds: number): Promise<boolean>;
  /** Stores one case's result once; false when the lease was lost or the run was cancelled. */
  record(id: string, owner: string, result: NewEvalResult): Promise<boolean>;
  /** Ends the run; false when the lease was lost or the run was cancelled. */
  finish(
    id: string,
    owner: string,
    outcome:
      | { readonly state: 'succeeded' }
      | { readonly state: 'failed'; readonly code: string; readonly message: string },
  ): Promise<boolean>;
  /** Ends the lease now, leaving the run `running`, so the next claim takes it at once. */
  release(id: string, owner: string): Promise<void>;
  /** The price in force now for `model`, or null when it has none. */
  price(model: string): Promise<ModelPrice | null>;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

// The api checked each case on save; anything else is a broken row, not a case to guess at.
function readCase(v: unknown): EvalCase {
  const id = v !== null && typeof v === 'object' && 'id' in v ? v.id : undefined;
  // case_id's CHECK, so a broken row fails the claim rather than every result insert.
  if (
    !isObject(v) ||
    typeof id !== 'string' ||
    id.length < 1 ||
    id.length > 64 ||
    !isObject(v['input'])
  ) {
    throw new Error('eval case is not {id, input, expected}');
  }
  const expected = v['expected'];
  if (!isObject(expected)) throw new Error('eval case expected is not an object');
  const fields: Record<string, string | number | boolean | null> = {};
  for (const [k, value] of Object.entries(expected)) {
    if (!isScalar(value)) throw new Error('eval case expected holds a non-scalar');
    fields[k] = value;
  }
  return { id, input: v['input'], expected: fields };
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

export function createEvalWorkRepository(db: Kysely<Database>): EvalWorkRepository {
  const repo: EvalWorkRepository = {
    async claim(owner, leaseSeconds) {
      const res = await sql<{
        id: string;
        workspace_id: string;
        model: string | null;
        prompt: string;
        output_schema: unknown;
        cases: unknown;
        done: number[];
      }>`
        WITH due AS (
          SELECT r.id FROM eval_runs r
           WHERE r.state = 'queued'
              OR (r.state = 'running' AND r.lease_expires_at <= now())
           ORDER BY r.created_at
           LIMIT 1
             FOR UPDATE SKIP LOCKED
        ), leased AS (
          UPDATE eval_runs r
             SET state = 'running',
                 started_at = coalesce(r.started_at, now()),
                 lease_owner = ${owner},
                 lease_expires_at = now() + make_interval(secs => ${leaseSeconds})
            FROM due
           WHERE r.id = due.id
          RETURNING r.id, r.workspace_id, r.suite_name, r.suite_version, r.model
        )
        SELECT l.id, l.workspace_id, l.model, s.prompt, s.output_schema, s.cases,
               coalesce((SELECT array_agg(e.case_index) FROM eval_results e WHERE e.run_id = l.id),
                        '{}') AS done
          FROM leased l
          JOIN eval_suites s ON s.workspace_id = l.workspace_id AND s.name = l.suite_name
                            AND s.version = l.suite_version`.execute(db);
      const row = res.rows[0];
      if (row === undefined) return null;
      let cases: EvalCase[];
      try {
        if (!isObject(row.output_schema)) throw new Error('output_schema is not an object');
        if (!Array.isArray(row.cases)) throw new Error('cases is not an array');
        const raw: readonly unknown[] = row.cases;
        cases = raw.map(readCase);
      } catch (err) {
        // A broken suite row would fail every claim of this run; end it rather than loop.
        await repo.finish(row.id, owner, {
          state: 'failed',
          code: 'eval_suite_unreadable',
          message: `the suite version can't be read: ${err instanceof Error ? err.message : String(err)}`,
        });
        return null;
      }
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        model: row.model,
        prompt: row.prompt,
        outputSchema: isObject(row.output_schema) ? row.output_schema : {},
        cases,
        done: new Set(row.done),
      };
    },

    async heartbeat(id, owner, leaseSeconds) {
      const row = await db
        .updateTable('eval_runs')
        .set({ lease_expires_at: sql<Date>`now() + make_interval(secs => ${leaseSeconds})` })
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .where('state', '=', 'running')
        .returning('id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async record(id, owner, r) {
      // INSERT ... SELECT from the run itself: no row comes back unless this worker still holds
      // it, and the primary key keeps a case from being scored twice.
      const res = await sql<{ case_index: number }>`
        INSERT INTO eval_results (run_id, workspace_id, case_index, case_id, outcome, output,
          mismatched, error_code, model_returned, prompt_tokens, completion_tokens, cost_micros,
          latency_ms)
        SELECT r.id, r.workspace_id, ${r.caseIndex}, ${r.caseId}, ${r.outcome},
               ${r.output === null ? null : JSON.stringify(r.output)}::jsonb,
               ${[...r.mismatched]}::text[], ${r.errorCode},
               ${r.modelReturned === null ? null : clip(r.modelReturned, 200)},
               ${r.promptTokens}, ${r.completionTokens},
               ${r.costMicros === null ? null : r.costMicros.toString()}::bigint, ${r.latencyMs}
          FROM eval_runs r
         WHERE r.id = ${id} AND r.lease_owner = ${owner} AND r.state = 'running'
        ON CONFLICT (run_id, case_index) DO NOTHING
        RETURNING case_index`.execute(db);
      if (res.rows.length > 0) return true;
      // Nothing inserted: the lease is gone, or a lapsed holder already scored this case.
      const held = await db
        .selectFrom('eval_runs')
        .select('id')
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .where('state', '=', 'running')
        .executeTakeFirst();
      return held !== undefined;
    },

    async finish(id, owner, outcome) {
      const row = await db
        .updateTable('eval_runs')
        .set({
          state: outcome.state,
          finished_at: sql<Date>`now()`,
          lease_owner: null,
          lease_expires_at: null,
          ...(outcome.state === 'failed'
            ? { error_code: clip(outcome.code, 100), error_message: clip(outcome.message, 500) }
            : {}),
        })
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .where('state', '=', 'running')
        .returning('id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async release(id, owner) {
      await db
        .updateTable('eval_runs')
        .set({ lease_expires_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('lease_owner', '=', owner)
        .where('state', '=', 'running')
        .execute();
    },

    async price(model) {
      const row = await db
        .selectFrom('ai_prices')
        .select([
          sql<string>`input_per_million_micros::text`.as('input'),
          sql<string>`output_per_million_micros::text`.as('output'),
        ])
        .where('model', '=', model)
        .where('effective_from', '<=', sql<Date>`now()`)
        .orderBy('effective_from', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined
        ? null
        : { inputPerMillionMicros: BigInt(row.input), outputPerMillionMicros: BigInt(row.output) };
    },
  };
  return repo;
}
