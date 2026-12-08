import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export interface IntegrationSummaryRecord {
  readonly name: string;
  readonly currentVersion: number;
  readonly title: string;
  readonly apiVersion: string;
  readonly operationCount: number;
  readonly updatedAt: Date;
  /** The uploaded mark's hash and whether it has a dark file (REQ-511); null when none. */
  readonly mark: { readonly sha256: string; readonly hasDark: boolean } | null;
}

/** An integration's stored mark, already sanitised by the api (REQ-511). */
export interface IntegrationMarkRecord {
  readonly light: string;
  readonly dark: string | null;
  readonly sha256: string;
}

export interface IntegrationVersionRecord {
  readonly version: number;
  readonly specSha256: string;
  readonly sourceUrl: string | null;
  readonly operationCount: number;
  readonly createdAt: Date;
}

export interface IntegrationOperationSummaryRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly method: string;
  readonly path: string;
  readonly tags: readonly string[];
}

/** The current version in full, less the operations' schemas. JSON columns come back unparsed. */
export interface IntegrationDetailRecord extends IntegrationSummaryRecord {
  readonly openapi: string;
  /** The current version's source URL; null when its spec was sent inline. */
  readonly sourceUrl: string | null;
  readonly servers: readonly string[];
  /** The current version's mapped security schemes; null when it was imported before they were kept. */
  readonly authSchemes: unknown;
  readonly skipped: unknown;
  readonly warnings: unknown;
  readonly operations: readonly IntegrationOperationSummaryRecord[];
  /** Newest first, at most INTEGRATION_VERSIONS_LISTED. */
  readonly versions: readonly IntegrationVersionRecord[];
}

export interface IntegrationOperationRecord extends IntegrationOperationSummaryRecord {
  readonly version: number;
  readonly servers: readonly string[];
  /** Alternatives by scheme name, or null when no kept scheme can carry the operation's auth. */
  readonly security: unknown;
  /** The version's schemes; null when it was imported before they were kept, so auth is unknown. */
  readonly authSchemes: unknown;
  readonly paramsSchema: unknown;
  readonly outputSchema: unknown;
  readonly paramsCheck: unknown;
  readonly outputCheck: unknown;
  /** The defs the two schemas reach, by name. */
  readonly defs: ReadonlyMap<string, unknown>;
}

export interface NewIntegrationOperation {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly method: string;
  readonly path: string;
  readonly paramsSchema: unknown;
  readonly outputSchema: unknown;
  readonly paramsCheck: unknown;
  readonly outputCheck: unknown;
  readonly defNames: readonly string[];
  readonly tags: readonly string[];
  /** Alternatives by scheme name; null when no kept scheme can carry the operation's auth. */
  readonly security: readonly (readonly string[])[] | null;
}

export interface NewIntegrationVersion {
  readonly name: string;
  readonly version: number;
  readonly openapi: string;
  readonly title: string;
  readonly apiVersion: string;
  readonly servers: readonly string[];
  readonly specSha256: string;
  /** Null for a spec sent inline. */
  readonly sourceUrl: string | null;
  /** Always a list in spec order: a null here would store the version as auth unknown. */
  readonly authSchemes: readonly { readonly name: string; readonly scheme: unknown }[];
  readonly skipped: unknown;
  readonly warnings: unknown;
  readonly defs: ReadonlyMap<string, unknown>;
  readonly operations: readonly NewIntegrationOperation[];
}

/** One operation of a version as a diff reads it; `schemas` only when it may have changed. */
export interface IntegrationDiffOperationRecord extends IntegrationOperationSummaryRecord {
  readonly schemas: { readonly params: unknown; readonly output: unknown } | null;
  /** The operation's security alternatives as stored (REQ-494); JSON comes back unparsed. */
  readonly security: unknown;
}

export interface IntegrationDiffSideRecord {
  /** False for a version imported before security schemes were kept, whose security is unknown. */
  readonly authKnown: boolean;
  /** Every operation of the version, in spec order. */
  readonly operations: readonly IntegrationDiffOperationRecord[];
  /** The defs the loaded schemas reach. */
  readonly defs: ReadonlyMap<string, unknown>;
}

/** One `call_operation` step of a published workflow's serving version (REQ-495). */
export interface IntegrationPinnedStepRecord {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  /** True when any of the workflow's pinned steps, listed or not, is on a breaking operation. */
  readonly workflowBreaking: boolean;
  readonly nodeId: string;
  readonly operation: string;
}

/** How many versions a detail read lists; older ones stay stored for steps that named them. */
export const INTEGRATION_VERSIONS_LISTED = 50;

// Rows per INSERT. An operation row carries four schemas, so its batches are smaller; both stay
// far under Postgres's 65,535 bind parameters.
const DEF_BATCH = 500;
const OPERATION_BATCH = 100;

/**
 * A workspace's integrations as the api manages them (REQ-493 part two). A writer calls
 * `reserve` first: it creates or locks the integration row, so versions are numbered one writer
 * at a time, and only then adds the version in the same transaction.
 */
export interface IntegrationRepository {
  /**
   * Locks the integration row until the transaction ends, inserting it when new. Returns the
   * version to write and the current version's spec hash (null for a new integration).
   */
  reserve(name: string): Promise<{
    readonly version: number;
    readonly currentSha256: string | null;
    /** False when the current version predates auth being kept, so the same text is worth storing again. */
    readonly currentAuthRecorded: boolean;
  }>;
  /** Adds the version with its defs and operations and points the integration at it. */
  addVersion(v: NewIntegrationVersion): Promise<void>;
  list(): Promise<readonly IntegrationSummaryRecord[]>;
  get(name: string): Promise<IntegrationDetailRecord | null>;
  /**
   * One operation with its defs, of the current version or of `version` when given (a step pins
   * one); null when any of them is missing.
   */
  operation(
    name: string,
    operationId: string,
    version?: number,
  ): Promise<IntegrationOperationRecord | null>;
  /** A pinned operation's method and checks only, for publish (REQ-494, D-1517); null when missing. */
  operationChecks(
    name: string,
    operationId: string,
    version: number,
  ): Promise<{ method: string; paramsCheck: unknown; outputCheck: unknown } | null>;
  /**
   * A pinned operation as a run sends it: method, path, the version's servers and the checks, for
   * a simulation (G12, D-1881); null when missing.
   */
  pinnedOperation(
    name: string,
    operationId: string,
    version: number,
  ): Promise<{
    method: string;
    path: string;
    servers: readonly string[];
    paramsCheck: unknown;
    outputCheck: unknown;
  } | null>;
  /** The integration's current version number; null when there is no such integration. */
  currentVersion(name: string): Promise<number | null>;
  /**
   * Both versions' operations for a diff (REQ-495). Schemas are loaded only for operations kept
   * in both whose stored schemas, endpoint or reached defs differ; null when a version is missing.
   */
  diffSides(
    name: string,
    from: number,
    to: number,
  ): Promise<{
    readonly before: IntegrationDiffSideRecord;
    readonly after: IntegrationDiffSideRecord;
  } | null>;
  /**
   * The `call_operation` steps of published workflows' serving versions that pin `version` of
   * the integration on one of `operationIds` (REQ-495), by workflow id then node order, at most
   * `limit` rows; `breakingIds` (a subset) marks the operations that break a step.
   */
  pinnedSteps(
    name: string,
    version: number,
    operationIds: readonly string[],
    breakingIds: readonly string[],
    limit: number,
  ): Promise<readonly IntegrationPinnedStepRecord[]>;
  /** Replaces the mark whole; false when there is no such integration. */
  setMark(name: string, mark: IntegrationMarkRecord): Promise<boolean>;
  /** False when there was no mark to remove. */
  removeMark(name: string): Promise<boolean>;
  mark(name: string): Promise<IntegrationMarkRecord | null>;
}

const json = (value: unknown): string => JSON.stringify(value);

/** How many characters of a workflow name or node id a diff lists before cutting it with `…`. */
export const PINNED_NAME_MAX = 200;

const clipped = (text: RawBuilder<string>): RawBuilder<string> =>
  sql<string>`CASE WHEN length(${text}) > ${PINNED_NAME_MAX}
                   THEN left(${text}, ${PINNED_NAME_MAX - 1}) || '…' ELSE ${text} END`;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createIntegrationRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): IntegrationRepository {
  const ws = scope.workspaceId;

  const summaries = () =>
    db
      .selectFrom('integrations as i')
      .innerJoin('integration_versions as v', (j) =>
        j
          .onRef('v.workspace_id', '=', 'i.workspace_id')
          .onRef('v.name', '=', 'i.name')
          .onRef('v.version', '=', 'i.current_version'),
      )
      .leftJoin('integration_marks as m', (j) =>
        j.onRef('m.workspace_id', '=', 'i.workspace_id').onRef('m.name', '=', 'i.name'),
      )
      .select([
        'm.sha256 as mark_sha256',
        sql<boolean>`m.dark IS NOT NULL`.as('mark_has_dark'),
        'i.name',
        'i.current_version',
        'v.title',
        'v.api_version',
        'v.operation_count',
        'i.updated_at',
        'v.openapi',
        'v.source_url',
        'v.servers',
        'v.auth_schemes',
        'v.skipped',
        'v.warnings',
      ])
      .where('i.workspace_id', '=', ws);

  type SummaryRow = Awaited<ReturnType<ReturnType<typeof summaries>['execute']>>[number];
  const toSummary = (r: SummaryRow): IntegrationSummaryRecord => ({
    name: r.name,
    currentVersion: r.current_version,
    title: r.title,
    apiVersion: r.api_version,
    operationCount: r.operation_count,
    updatedAt: r.updated_at,
    mark: r.mark_sha256 === null ? null : { sha256: r.mark_sha256, hasDark: r.mark_has_dark },
  });

  return {
    async reserve(name) {
      // A new name: the insert holds the row lock, and a concurrent first import waits on it,
      // then finds the row below. The version row it points at follows before commit.
      const created = await db
        .insertInto('integrations')
        .values({ workspace_id: ws, name, current_version: 1 })
        .onConflict((oc) => oc.doNothing())
        .returning('name')
        .executeTakeFirst();
      if (created !== undefined)
        return { version: 1, currentSha256: null, currentAuthRecorded: false };
      // Lock the integration row alone: a join here would be re-checked against the version row
      // read before the wait, which no longer matches once the other writer moves the pointer.
      const locked = await db
        .selectFrom('integrations')
        .select('current_version')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const current = await db
        .selectFrom('integration_versions')
        .select(['spec_sha256', sql<boolean>`auth_schemes IS NOT NULL`.as('auth_recorded')])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', '=', locked.current_version)
        .executeTakeFirstOrThrow();
      return {
        version: locked.current_version + 1,
        currentSha256: current.spec_sha256,
        currentAuthRecorded: current.auth_recorded,
      };
    },

    async addVersion(v) {
      await db
        .insertInto('integration_versions')
        .values({
          workspace_id: ws,
          name: v.name,
          version: v.version,
          openapi: v.openapi,
          title: v.title,
          api_version: v.apiVersion,
          servers: [...v.servers],
          spec_sha256: v.specSha256,
          source_url: v.sourceUrl,
          auth_schemes: json(v.authSchemes),
          operation_count: v.operations.length,
          skipped: json(v.skipped),
          warnings: json(v.warnings),
        })
        .execute();
      for (const batch of chunks([...v.defs], DEF_BATCH)) {
        await db
          .insertInto('integration_defs')
          .values(
            batch.map(([defName, schema]) => ({
              workspace_id: ws,
              name: v.name,
              version: v.version,
              def_name: defName,
              schema: json(schema),
            })),
          )
          .execute();
      }
      for (const [b, batch] of chunks(v.operations, OPERATION_BATCH).entries()) {
        await db
          .insertInto('integration_operations')
          .values(
            batch.map((op, i) => ({
              workspace_id: ws,
              name: v.name,
              version: v.version,
              operation_id: op.id,
              seq: b * OPERATION_BATCH + i,
              method: op.method,
              path: op.path,
              title: op.name,
              description: op.description,
              params_schema: json(op.paramsSchema),
              output_schema: json(op.outputSchema),
              params_check: json(op.paramsCheck),
              output_check: json(op.outputCheck),
              def_names: [...op.defNames],
              tags: [...op.tags],
              security: json(op.security),
            })),
          )
          .execute();
      }
      if (v.version > 1) {
        await db
          .updateTable('integrations')
          .set({ current_version: v.version, updated_at: sql<Date>`now()` })
          .where('workspace_id', '=', ws)
          .where('name', '=', v.name)
          .execute();
      }
    },

    async list() {
      return (await summaries().orderBy('i.name').execute()).map(toSummary);
    },

    async get(name) {
      const row = await summaries().where('i.name', '=', name).executeTakeFirst();
      if (row === undefined) return null;
      const operations = await db
        .selectFrom('integration_operations')
        .select(['operation_id', 'title', 'description', 'method', 'path', 'tags'])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', '=', row.current_version)
        .orderBy('seq')
        .execute();
      const versions = await db
        .selectFrom('integration_versions')
        .select(['version', 'spec_sha256', 'source_url', 'operation_count', 'created_at'])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .limit(INTEGRATION_VERSIONS_LISTED)
        .execute();
      return {
        ...toSummary(row),
        openapi: row.openapi,
        sourceUrl: row.source_url,
        servers: row.servers,
        authSchemes: row.auth_schemes,
        skipped: row.skipped,
        warnings: row.warnings,
        operations: operations.map((o) => ({
          id: o.operation_id,
          name: o.title,
          description: o.description,
          method: o.method,
          path: o.path,
          tags: o.tags,
        })),
        versions: versions.map((r) => ({
          version: r.version,
          specSha256: r.spec_sha256,
          sourceUrl: r.source_url,
          operationCount: r.operation_count,
          createdAt: r.created_at,
        })),
      };
    },

    async operationChecks(name, operationId, version) {
      const row = await db
        .selectFrom('integration_operations')
        .select(['method', 'params_check', 'output_check'])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', '=', version)
        .where('operation_id', '=', operationId)
        .executeTakeFirst();
      return row === undefined
        ? null
        : { method: row.method, paramsCheck: row.params_check, outputCheck: row.output_check };
    },

    async pinnedOperation(name, operationId, version) {
      const row = await db
        // Versions before operations, the order writes and migrations take them (D-1513).
        .selectFrom('integration_versions as v')
        .innerJoin('integration_operations as o', (j) =>
          j
            .onRef('o.workspace_id', '=', 'v.workspace_id')
            .onRef('o.name', '=', 'v.name')
            .onRef('o.version', '=', 'v.version'),
        )
        .select(['o.method', 'o.path', 'o.params_check', 'o.output_check', 'v.servers'])
        .where('v.workspace_id', '=', ws)
        .where('v.name', '=', name)
        .where('v.version', '=', version)
        .where('o.operation_id', '=', operationId)
        .executeTakeFirst();
      return row === undefined
        ? null
        : {
            method: row.method,
            path: row.path,
            servers: row.servers,
            paramsCheck: row.params_check,
            outputCheck: row.output_check,
          };
    },

    async operation(name, operationId, version) {
      // A pinned version is read directly; otherwise the integration row names the current one.
      const pinned =
        version ??
        (
          await db
            .selectFrom('integrations')
            .select('current_version')
            .where('workspace_id', '=', ws)
            .where('name', '=', name)
            .executeTakeFirst()
        )?.current_version;
      if (pinned === undefined) return null;
      const op = await db
        // Versions before operations, the order writes and migrations take them.
        .selectFrom('integration_versions as v')
        .innerJoin('integration_operations as o', (j) =>
          j
            .onRef('o.workspace_id', '=', 'v.workspace_id')
            .onRef('o.name', '=', 'v.name')
            .onRef('o.version', '=', 'v.version'),
        )
        .select([
          'o.version',
          'o.operation_id',
          'o.title',
          'o.description',
          'o.method',
          'o.path',
          'o.params_schema',
          'o.output_schema',
          'o.params_check',
          'o.output_check',
          'o.def_names',
          'o.tags',
          'o.security',
          'v.servers',
          'v.auth_schemes',
        ])
        .where('o.workspace_id', '=', ws)
        .where('o.name', '=', name)
        .where('o.version', '=', pinned)
        .where('o.operation_id', '=', operationId)
        .executeTakeFirst();
      if (op === undefined) return null;
      const defs =
        op.def_names.length === 0
          ? []
          : await db
              .selectFrom('integration_defs')
              .select(['def_name', 'schema'])
              .where('workspace_id', '=', ws)
              .where('name', '=', name)
              .where('version', '=', op.version)
              .where('def_name', 'in', op.def_names)
              .orderBy('def_name')
              .execute();
      return {
        version: op.version,
        id: op.operation_id,
        name: op.title,
        description: op.description,
        method: op.method,
        path: op.path,
        tags: op.tags,
        servers: op.servers,
        security: op.security,
        authSchemes: op.auth_schemes,
        paramsSchema: op.params_schema,
        outputSchema: op.output_schema,
        paramsCheck: op.params_check,
        outputCheck: op.output_check,
        defs: new Map(defs.map((d) => [d.def_name, d.schema])),
      };
    },

    async currentVersion(name) {
      const row = await db
        .selectFrom('integrations')
        .select('current_version')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      return row?.current_version ?? null;
    },

    async diffSides(name, from, to) {
      const found = await db
        .selectFrom('integration_versions')
        .select(['version', sql<boolean>`auth_schemes IS NOT NULL`.as('auth_known')])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', 'in', [from, to])
        .execute();
      if (found.length !== new Set([from, to]).size) return null;

      // Defs whose stored schema differs or that only one version has. jsonb compares by value,
      // so key order in what was stored doesn't matter.
      const changedDefs = new Set(
        (
          await sql<{ def_name: string }>`
            SELECT coalesce(a.def_name, b.def_name) AS def_name
            FROM (SELECT def_name, schema FROM integration_defs
                  WHERE workspace_id = ${ws} AND name = ${name} AND version = ${from}) a
            FULL JOIN (SELECT def_name, schema FROM integration_defs
                       WHERE workspace_id = ${ws} AND name = ${name} AND version = ${to}) b
              ON a.def_name = b.def_name
            WHERE a.schema IS DISTINCT FROM b.schema`.execute(db)
        ).rows.map((r) => r.def_name),
      );

      // md5 of jsonb's canonical text stands in for the schemas, so unchanged operations never
      // leave the database.
      const listed = await db
        .selectFrom('integration_operations')
        .select([
          'version',
          'operation_id',
          'title',
          'description',
          'method',
          'path',
          'tags',
          'security',
          'def_names',
          sql<string>`md5(params_schema::text) || md5(output_schema::text)`.as('shape'),
        ])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', 'in', [from, to])
        .orderBy('version')
        .orderBy('seq')
        .execute();
      const fromRows = listed.filter((r) => r.version === from);
      const toRows = listed.filter((r) => r.version === to);
      const fromById = new Map(fromRows.map((r) => [r.operation_id, r]));
      const candidates = new Set<string>();
      for (const r of toRows) {
        const was = fromById.get(r.operation_id);
        if (was === undefined) continue;
        if (
          was.shape !== r.shape ||
          was.method !== r.method ||
          was.path !== r.path ||
          JSON.stringify(was.security) !== JSON.stringify(r.security) ||
          was.def_names.some((d) => changedDefs.has(d)) ||
          r.def_names.some((d) => changedDefs.has(d))
        )
          candidates.add(r.operation_id);
      }

      const schemas = new Map<string, { params: unknown; output: unknown }>();
      if (candidates.size > 0) {
        const rows = await db
          .selectFrom('integration_operations')
          .select(['version', 'operation_id', 'params_schema', 'output_schema'])
          .where('workspace_id', '=', ws)
          .where('name', '=', name)
          .where('version', 'in', [from, to])
          .where('operation_id', 'in', [...candidates])
          .execute();
        for (const r of rows)
          schemas.set(`${String(r.version)}:${r.operation_id}`, {
            params: r.params_schema,
            output: r.output_schema,
          });
      }

      const side = async (
        version: number,
        rows: typeof listed,
      ): Promise<IntegrationDiffSideRecord> => {
        const reached = new Set<string>();
        for (const r of rows)
          if (candidates.has(r.operation_id)) for (const d of r.def_names) reached.add(d);
        const defs =
          reached.size === 0
            ? []
            : await db
                .selectFrom('integration_defs')
                .select(['def_name', 'schema'])
                .where('workspace_id', '=', ws)
                .where('name', '=', name)
                .where('version', '=', version)
                .where('def_name', 'in', [...reached])
                .execute();
        return {
          authKnown: found.find((f) => f.version === version)?.auth_known ?? false,
          operations: rows.map((r) => ({
            id: r.operation_id,
            name: r.title,
            description: r.description,
            method: r.method,
            path: r.path,
            tags: r.tags,
            security: r.security,
            schemas: candidates.has(r.operation_id)
              ? (schemas.get(`${String(version)}:${r.operation_id}`) ?? null)
              : null,
          })),
          defs: new Map(defs.map((d) => [d.def_name, d.schema])),
        };
      };
      return { before: await side(from, fromRows), after: await side(to, toRows) };
    },

    async setMark(name, mark) {
      // The FK refuses an unknown name inside the insert, so check first for a plain false.
      const exists = await db
        .selectFrom('integrations')
        .select('name')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      if (exists === undefined) return false;
      const row = {
        light: mark.light,
        dark: mark.dark,
        sha256: mark.sha256,
        updated_at: sql<Date>`now()`,
      };
      await db
        .insertInto('integration_marks')
        .values({ workspace_id: ws, name, ...row })
        .onConflict((oc) => oc.columns(['workspace_id', 'name']).doUpdateSet(row))
        .execute();
      return true;
    },

    async removeMark(name) {
      const gone = await db
        .deleteFrom('integration_marks')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      return gone.numDeletedRows > 0n;
    },

    async mark(name) {
      const row = await db
        .selectFrom('integration_marks')
        .select(['light', 'dark', 'sha256'])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      return row ?? null;
    },

    async pinnedSteps(name, version, operationIds, breakingIds, limit) {
      if (operationIds.length === 0) return [];
      // Only what publish accepts pins a step: a literal integration, version and operation. A
      // published workflow always has its serving version row (REQ-220). The workflow's flag is
      // taken over all its pinned steps before the limit, so a cut list never under-reports it,
      // and long names are cut so the row limit also bounds the bytes.
      const rows = await sql<{
        workflow_id: string;
        workflow_name: string;
        workflow_version: number;
        workflow_breaking: boolean;
        node_id: string;
        operation: string;
      }>`
        SELECT workflow_id, workflow_name, workflow_version, workflow_breaking, node_id, operation
          FROM (
            SELECT workflow_id, workflow_name, workflow_version, node_id, operation, ord,
                   bool_or(operation = ANY(${[...breakingIds]}::text[]))
                     OVER (PARTITION BY workflow_id) AS workflow_breaking
              FROM (
                -- Narrow rows first (OFFSET 0 keeps them apart), so the window sorts no jsonb.
                SELECT w.id AS workflow_id,
                       ${clipped(sql`w.name`)} AS workflow_name,
                       w.published_version AS workflow_version,
                       ${clipped(sql`n.node ->> 'id'`)} AS node_id,
                       n.node #>> '{params,operation}' AS operation,
                       n.ord
                  FROM workflows w
                  JOIN workflow_versions v
                    ON v.workspace_id = w.workspace_id AND v.workflow_id = w.id
                   AND v.version = w.published_version
                 CROSS JOIN LATERAL jsonb_array_elements(
                         CASE WHEN jsonb_typeof(v.definition -> 'nodes') = 'array'
                              THEN v.definition -> 'nodes' ELSE '[]'::jsonb END)
                       WITH ORDINALITY AS n(node, ord)
                 WHERE w.workspace_id = ${ws}
                   AND w.status = 'published'
                   AND jsonb_typeof(n.node) = 'object'
                   AND n.node ->> 'type' = 'call_operation'
                   AND jsonb_typeof(n.node -> 'id') = 'string'
                   AND n.node #>> '{params,integration}' = ${name}
                   AND n.node #> '{params,version}' = to_jsonb(${version}::int)
                   AND n.node #>> '{params,operation}' = ANY(${[...operationIds]}::text[])
                OFFSET 0
              ) AS pinned
          ) AS steps
         ORDER BY workflow_id, ord
         LIMIT ${limit}`.execute(db);
      return rows.rows.map((r) => ({
        workflowId: r.workflow_id,
        workflowName: r.workflow_name,
        workflowVersion: r.workflow_version,
        workflowBreaking: r.workflow_breaking,
        nodeId: r.node_id,
        operation: r.operation,
      }));
    },
  };
}
