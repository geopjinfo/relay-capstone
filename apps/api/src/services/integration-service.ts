import { createHash } from 'node:crypto';
import {
  INTEGRATION_METHODS,
  JsonObject,
  SkippedOperation,
  type Integration,
  type IntegrationOperation,
  type IntegrationSummary,
} from '@relay/contract';
import type {
  AuditRepository,
  IntegrationDetailRecord,
  IntegrationOperationRecord,
  IntegrationOperationSummaryRecord,
  IntegrationRepository,
  IntegrationSummaryRecord,
  NewIntegrationOperation,
  UnitOfWork,
} from '@relay/db';
import { z } from 'zod';
import type { ImportedSpec, Json } from '@relay/openapi-import';
import type { AuditSource } from '../lib/audit-source.js';
import type { SpecImporter } from '../openapi-import-worker.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface IntegrationRepositories {
  readonly integrations: IntegrationRepository;
  readonly audit: AuditRepository;
}

export interface IntegrationPutView {
  readonly detail: Integration;
  /** False when the spec matched the current version's byte for byte and nothing was stored. */
  readonly created: boolean;
}

export interface IntegrationService {
  /** Imports the spec and stores it as the next version, unless it is the current one again. */
  put(name: string, spec: string, source: AuditSource): Promise<Result<IntegrationPutView>>;
  list(): Promise<Result<readonly IntegrationSummary[]>>;
  get(name: string): Promise<Result<Integration>>;
  operation(name: string, operationId: string): Promise<Result<IntegrationOperation>>;
}

// Stored JSON comes back as `unknown`: these read it into the wire shapes, and a row that doesn't
// fit is a bug worth a 500 rather than a malformed answer.
const Strings = z.array(z.string());
const Skipped = z.array(SkippedOperation);
const Method = z.enum(INTEGRATION_METHODS);
const SchemaJson = z.union([JsonObject, z.boolean()]);

function toSummary(s: IntegrationSummaryRecord): IntegrationSummary {
  return {
    name: s.name,
    current_version: s.currentVersion,
    title: s.title,
    api_version: s.apiVersion,
    operation_count: s.operationCount,
    updated_at: s.updatedAt.toISOString(),
  };
}

function toOperationSummary(o: IntegrationOperationSummaryRecord) {
  return {
    id: o.id,
    name: o.name,
    ...(o.description === null ? {} : { description: o.description }),
    method: Method.parse(o.method),
    path: o.path,
  };
}

const toDetail = (d: IntegrationDetailRecord): Integration => ({
  ...toSummary(d),
  openapi: d.openapi,
  servers: [...d.servers],
  operations: d.operations.map(toOperationSummary),
  skipped: Skipped.parse(d.skipped),
  warnings: Strings.parse(d.warnings),
  versions: d.versions.map((v) => ({
    version: v.version,
    spec_sha256: v.specSha256,
    operation_count: v.operationCount,
    created_at: v.createdAt.toISOString(),
  })),
});

const toOperation = (name: string, o: IntegrationOperationRecord): IntegrationOperation => ({
  ...toOperationSummary(o),
  integration: name,
  version: o.version,
  params_schema: JsonObject.parse(o.paramsSchema),
  output_schema: SchemaJson.parse(o.outputSchema),
  params_check: JsonObject.parse(o.paramsCheck),
  output_check: JsonObject.parse(o.outputCheck),
  defs: Object.fromEntries([...o.defs].map(([n, s]) => [n, SchemaJson.parse(s)])),
});

/** The longest `openapi` label stored; the importer accepts any 3.0.x or 3.1.x. */
const MAX_OPENAPI_LABEL = 32;
/** Seconds a caller waits before retrying when every import slot is taken. */
const BUSY_RETRY_SECONDS = 5;

const isSchema = (v: Json | undefined): boolean =>
  typeof v === 'boolean' || (typeof v === 'object' && v !== null && !Array.isArray(v));

function schemaOrThrow(v: Json | undefined, where: string): Json {
  // The importer only produces objects and booleans; the table's CHECK would refuse anything else.
  if (v === undefined || !isSchema(v))
    throw new Error(`importer returned a non-schema for ${where}`);
  return v;
}

// Postgres can't store a NUL in text or jsonb, nor an unpaired UTF-16 surrogate in jsonb.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const unstorable = (s: string): boolean => s.includes('\u0000') || LONE_SURROGATE.test(s);

/** True when any string or key in what would be stored holds a character Postgres refuses. */
function holdsUnstorable(spec: ImportedSpec): boolean {
  const stack: unknown[] = [spec];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (typeof next === 'string') {
      if (unstorable(next)) return true;
    } else if (Array.isArray(next)) {
      const items: unknown[] = next;
      for (const item of items) stack.push(item);
    } else if (typeof next === 'object' && next !== null) {
      for (const [key, value] of Object.entries(next)) {
        if (unstorable(key)) return true;
        stack.push(value);
      }
    }
  }
  return false;
}

function toOperations(spec: ImportedSpec): NewIntegrationOperation[] {
  return spec.operations.map((op) => ({
    id: op.id,
    name: op.name,
    description: op.description ?? null,
    method: op.method,
    path: op.path,
    paramsSchema: op.params_schema,
    outputSchema: schemaOrThrow(op.output_schema, `${op.id} output_schema`),
    paramsCheck: op.params_check,
    outputCheck: op.output_check,
    defNames: op.defs,
  }));
}

/**
 * Integrations imported from OpenAPI specs (REQ-493 part two, D-1293). The import runs on a
 * worker thread before any transaction opens; the write then locks the integration row, numbers
 * the version and stores it with its audit row in one transaction.
 */
export function createIntegrationService(deps: {
  readonly uow: UnitOfWork<IntegrationRepositories>;
  readonly importer: SpecImporter;
}): IntegrationService {
  const notFound = (what: string) => fail('not_found', `${what} not found`);

  return {
    async put(name, spec, source) {
      const outcome = await deps.importer(spec);
      if (!outcome.ok) {
        if (outcome.code === 'import_busy')
          return {
            ok: false,
            error: {
              code: 'rate_limited',
              message: outcome.message,
              retryAfterSeconds: BUSY_RETRY_SECONDS,
            },
          };
        return fail('spec_refused', outcome.message, [
          { code: outcome.code, path: 'spec', message: outcome.message },
        ]);
      }
      const imported = outcome.spec;
      if (imported.openapi.length > MAX_OPENAPI_LABEL) {
        const message = `openapi ${imported.openapi.slice(0, MAX_OPENAPI_LABEL)}… is not a version this importer reads`;
        return fail('spec_refused', message, [
          { code: 'unsupported_version', path: 'spec', message },
        ]);
      }
      if (holdsUnstorable(imported)) {
        const message =
          'the spec holds a NUL character or an unpaired surrogate, which an integration cannot store';
        return fail('spec_refused', message, [{ code: 'invalid_document', path: 'spec', message }]);
      }
      const sha = createHash('sha256').update(spec, 'utf8').digest('hex');
      const defs = new Map(
        Object.entries(imported.defs).map(([n, s]): [string, Json] => [
          n,
          schemaOrThrow(s, `def ${n}`),
        ]),
      );
      const operations = toOperations(imported);

      return deps.uow.transaction(async ({ integrations, audit }) => {
        const { version, currentSha256 } = await integrations.reserve(name);
        let created = false;
        if (currentSha256 !== sha) {
          await integrations.addVersion({
            name,
            version,
            openapi: imported.openapi,
            title: imported.title,
            apiVersion: imported.version,
            servers: imported.servers,
            specSha256: sha,
            skipped: imported.skipped,
            warnings: imported.warnings,
            defs,
            operations,
          });
          created = true;
          // REQ-215: what was stored, never the spec itself.
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'integration_version_added',
            targetType: 'integration',
            targetId: name,
            summary: {
              version,
              spec_sha256: sha,
              title: imported.title,
              operation_count: operations.length,
              skipped_count: imported.skipped.length,
            },
          });
        }
        const detail = await integrations.get(name);
        if (detail === null) throw new Error(`integration ${name} vanished after its write`);
        return ok({ detail: toDetail(detail), created });
      });
    },

    list: () =>
      deps.uow.transaction(async ({ integrations }) =>
        ok((await integrations.list()).map(toSummary)),
      ),

    get: (name) =>
      deps.uow.transaction(async ({ integrations }) => {
        const found = await integrations.get(name);
        return found === null ? notFound(`integration ${name}`) : ok(toDetail(found));
      }),

    operation: (name, operationId) =>
      deps.uow.transaction(async ({ integrations }) => {
        const found = await integrations.operation(name, operationId);
        return found === null
          ? notFound(`operation ${operationId} of integration ${name}`)
          : ok(toOperation(name, found));
      }),
  };
}
