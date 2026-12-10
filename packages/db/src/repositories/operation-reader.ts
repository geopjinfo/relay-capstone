import type {
  OperationMethod,
  OperationRef,
  OperationSource,
  PinnedOperation,
} from '@relay/engine';
import type { Kysely } from 'kysely';
import { asDatabaseFailure } from '../datasource/unit-of-work.js';
import { withWorkspace } from '../datasource/workspace-session.js';
import type { Database } from '../schema/tables.js';

const METHODS: ReadonlySet<string> = new Set([
  'GET',
  'PUT',
  'POST',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'PATCH',
  'TRACE',
]);

function isMethod(value: string): value is OperationMethod {
  return METHODS.has(value);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The worker's read of a pinned operation (REQ-494, D-1514): one statement, no transaction, by
 * the run's workspace. Migration 0080 grants only the columns read here.
 */
export function createOperationReader(
  db: Kysely<Database>,
  workspaceOf?: () => string,
): OperationSource {
  return {
    async get(ref: OperationRef): Promise<PinnedOperation | null> {
      const read = (ex: Kysely<Database>) =>
        ex
          // Versions before operations, the order writes and migrations take them (D-1513).
          .selectFrom('integration_versions as v')
          .innerJoin('integration_operations as o', (j) =>
            j
              .onRef('o.workspace_id', '=', 'v.workspace_id')
              .onRef('o.name', '=', 'v.name')
              .onRef('o.version', '=', 'v.version'),
          )
          .select(['o.method', 'o.path', 'o.params_check', 'o.output_check', 'v.servers'])
          .where('v.workspace_id', '=', ref.workspaceId)
          .where('v.name', '=', ref.integration)
          .where('v.version', '=', ref.version)
          .where('o.operation_id', '=', ref.operation)
          .executeTakeFirst();
      // REQ-714: under the worker's policies the read runs in a transaction naming its workspace.
      const row = await (
        workspaceOf === undefined ? read(db) : withWorkspace(db, workspaceOf(), read)
      ).catch((err: unknown) => {
        throw asDatabaseFailure(err);
      });
      if (row === undefined) return null;
      const method = row.method.toUpperCase();
      if (!isMethod(method)) throw new Error(`stored operation method ${row.method} is not HTTP`);
      const paramsCheck = row.params_check;
      if (!isRecord(paramsCheck)) throw new Error('stored params_check is not an object');
      return {
        method,
        path: row.path,
        servers: row.servers,
        paramsCheck,
        outputCheck: row.output_check,
      };
    },
  };
}
