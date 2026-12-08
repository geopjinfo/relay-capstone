import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A labelled case: the input that fills the prompt and the output fields it should get. */
export interface EvalCase {
  readonly id: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly expected: Readonly<Record<string, string | number | boolean | null>>;
}

/** One version of a suite without its prompt, schema or cases (REQ-283). */
export interface EvalSuiteSummary {
  readonly name: string;
  readonly version: number;
  readonly model: string | null;
  readonly caseCount: number;
  /** The user or key id; null for the demo token. */
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

export interface EvalSuite extends EvalSuiteSummary {
  readonly prompt: string;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly cases: readonly EvalCase[];
}

export interface NewEvalSuite {
  readonly prompt: string;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly model: string | null;
  readonly cases: readonly EvalCase[];
}

export interface EvalSuiteRepository {
  /**
   * Serializes suite saves in the workspace for the rest of the transaction, so the suite count
   * and the newest version read before a save can't change before it commits.
   */
  lock(): Promise<void>;
  /** The newest version of each suite, by name, at most `limit`. */
  listCurrent(limit: number): Promise<EvalSuiteSummary[]>;
  countSuites(): Promise<number>;
  /** The newest version in full, or null for an unknown name. */
  latest(name: string): Promise<EvalSuite | null>;
  /** One version in full, or null. */
  version(name: string, version: number): Promise<EvalSuite | null>;
  /** Every version without cases, newest first, at most `limit`. */
  versions(name: string, limit: number): Promise<EvalSuiteSummary[]>;
  /** Stores `version`; call under `lock()` after checking it is the newest plus one. */
  insert(name: string, version: number, suite: NewEvalSuite, by: string | null): Promise<EvalSuite>;
}

const SUMMARY = ['name', 'version', 'model', 'case_count', 'created_by', 'created_at'] as const;
const FULL = [...SUMMARY, 'prompt', 'output_schema', 'cases'] as const;

interface SummaryRow {
  name: string;
  version: number;
  model: string | null;
  case_count: number;
  created_by: string | null;
  created_at: Date;
}

interface FullRow extends SummaryRow {
  prompt: string;
  output_schema: unknown;
  cases: unknown;
}

// jsonb comes back parsed; the api checked the shape on the way in, so anything else is a
// broken row rather than a value to guess at.
const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function readCase(v: unknown): EvalCase {
  if (!isObject(v) || typeof v['id'] !== 'string' || !isObject(v['input'])) {
    throw new Error('eval case is not {id, input, expected}');
  }
  const expected = v['expected'];
  if (!isObject(expected)) throw new Error('eval case expected is not an object');
  const fields: Record<string, string | number | boolean | null> = {};
  for (const [k, value] of Object.entries(expected)) {
    if (!isScalar(value)) throw new Error('eval case expected holds a non-scalar');
    fields[k] = value;
  }
  return { id: v['id'], input: v['input'], expected: fields };
}

const toSummary = (r: SummaryRow): EvalSuiteSummary => ({
  name: r.name,
  version: r.version,
  model: r.model,
  caseCount: r.case_count,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

function toSuite(r: FullRow): EvalSuite {
  if (!isObject(r.output_schema)) throw new Error('eval suite output_schema is not an object');
  if (!Array.isArray(r.cases)) throw new Error('eval suite cases is not an array');
  const list: readonly unknown[] = r.cases;
  return {
    ...toSummary(r),
    prompt: r.prompt,
    outputSchema: r.output_schema,
    cases: list.map(readCase),
  };
}

/** The api's eval suites; part two's worker reads the version a run names. */
export function createEvalSuiteRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): EvalSuiteRepository {
  const ws = scope.workspaceId;
  const suites = () => db.selectFrom('eval_suites').where('workspace_id', '=', ws);
  return {
    async lock() {
      // An advisory lock, not row locks: the count must also see a new suite inserted meanwhile.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.eval_suites:${ws}`}, 0))`.execute(
        db,
      );
    },

    async listCurrent(limit) {
      const rows = await suites()
        .select(SUMMARY)
        .distinctOn('name')
        .orderBy('name')
        .orderBy('version', 'desc')
        .limit(limit)
        .execute();
      return rows.map(toSummary);
    },

    async countSuites() {
      const row = await suites()
        .select((eb) => eb.fn.count<string>('name').distinct().as('n'))
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async latest(name) {
      const row = await suites()
        .select(FULL)
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined ? null : toSuite(row);
    },

    async version(name, version) {
      const row = await suites()
        .select(FULL)
        .where('name', '=', name)
        .where('version', '=', version)
        .executeTakeFirst();
      return row === undefined ? null : toSuite(row);
    },

    async versions(name, limit) {
      const rows = await suites()
        .select(SUMMARY)
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .limit(limit)
        .execute();
      return rows.map(toSummary);
    },

    async insert(name, version, suite, by) {
      const row = await db
        .insertInto('eval_suites')
        .values({
          workspace_id: ws,
          name,
          version,
          prompt: suite.prompt,
          output_schema: JSON.stringify(suite.outputSchema),
          model: suite.model,
          cases: JSON.stringify(suite.cases),
          created_by: by,
        })
        .returning(FULL)
        .executeTakeFirstOrThrow();
      return toSuite(row);
    },
  };
}
