import { createHash } from 'node:crypto';
import {
  integrationSourceUrl,
  IntegrationAuthScheme,
  INTEGRATION_DIFF_STEPS_LISTED,
  INTEGRATION_METHODS,
  JsonObject,
  SkippedOperation,
  type Integration,
  type IntegrationDiff,
  type IntegrationMark,
  type IntegrationOperation,
  type IntegrationSummary,
  type PutIntegrationMarkRequest,
  type PutIntegrationRequest,
} from '@relay/contract';
import type {
  AuditRepository,
  IntegrationDetailRecord,
  IntegrationDiffSideRecord,
  IntegrationOperationRecord,
  IntegrationOperationSummaryRecord,
  IntegrationPinnedStepRecord,
  IntegrationRepository,
  IntegrationSummaryRecord,
  NewIntegrationOperation,
  UnitOfWork,
} from '@relay/db';
import { z } from 'zod';
import {
  createOperationDiffer,
  type DiffOperation,
  type ImportedSpec,
  type Json,
} from '@relay/openapi-import';
import type { AuditSource } from '../lib/audit-source.js';
import { sanitiseMark } from '../lib/svg-mark.js';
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

/** Why a spec URL gave no text to import. */
export type SpecFetchFailure =
  'fetch_failed' | 'fetch_timeout' | 'fetch_redirected' | 'destination_blocked' | 'too_large';

export type SpecFetchOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: SpecFetchFailure; readonly message: string };

/**
 * The port a URL import fetches through: one GET of an https URL, no redirects, the body as text.
 * The composition root builds it on the SSRF guard, so only public addresses are reached.
 */
export type SpecFetcher = (url: string) => Promise<SpecFetchOutcome>;

/** Fetches running at once in this process; more answer 429 straight away. */
export const MAX_CONCURRENT_FETCHES = 2;

export interface IntegrationService {
  /**
   * Imports the spec, sent inline or fetched from its URL, and stores it as the next version,
   * unless it is the current one again.
   */
  put(
    name: string,
    body: PutIntegrationRequest,
    source: AuditSource,
  ): Promise<Result<IntegrationPutView>>;
  list(): Promise<Result<readonly IntegrationSummary[]>>;
  get(name: string): Promise<Result<Integration>>;
  operation(
    name: string,
    operationId: string,
    version?: number,
  ): Promise<Result<IntegrationOperation>>;
  /** What changed between two stored versions; by default the current one and the one before. */
  diff(name: string, from?: number, to?: number): Promise<Result<IntegrationDiff>>;
  /** Sanitises and stores the mark, replacing any earlier one (REQ-511). */
  setMark(
    name: string,
    body: PutIntegrationMarkRequest,
    source: AuditSource,
  ): Promise<Result<IntegrationMark>>;
  removeMark(name: string, source: AuditSource): Promise<Result<null>>;
  /** One stored file; dark falls back to light when only a light one was sent. */
  markFile(
    name: string,
    theme: 'light' | 'dark',
  ): Promise<Result<{ readonly svg: string; readonly sha256: string }>>;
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
    ...(s.mark === null ? {} : { mark: { sha256: s.mark.sha256, has_dark: s.mark.hasDark } }),
  };
}

function toOperationSummary(o: IntegrationOperationSummaryRecord) {
  return {
    id: o.id,
    name: o.name,
    ...(o.description === null ? {} : { description: o.description }),
    method: Method.parse(o.method),
    path: o.path,
    tags: [...o.tags],
  };
}

interface NamedScheme {
  readonly name: string;
  readonly scheme: IntegrationAuthScheme;
}

const StoredSchemes = z
  .array(z.strictObject({ name: z.string(), scheme: IntegrationAuthScheme }))
  .nullable();

/** Stored schemes in spec order (kept as an array: jsonb objects lose key order). */
const parseSchemes = (stored: unknown): NamedScheme[] | null => StoredSchemes.parse(stored);

const Security = z.array(z.array(z.string())).nullable();

const toDetail = (d: IntegrationDetailRecord): Integration => ({
  ...toSummary(d),
  openapi: d.openapi,
  source_url: d.sourceUrl,
  servers: [...d.servers],
  auth_schemes: parseSchemes(d.authSchemes),
  operations: d.operations.map(toOperationSummary),
  skipped: Skipped.parse(d.skipped),
  warnings: Strings.parse(d.warnings),
  versions: d.versions.map((v) => ({
    version: v.version,
    spec_sha256: v.specSha256,
    source_url: v.sourceUrl,
    operation_count: v.operationCount,
    created_at: v.createdAt.toISOString(),
  })),
});

/** The operation's auth: omitted when its version predates auth being kept, so it reads as unknown. */
function operationAuth(
  o: IntegrationOperationRecord,
): Pick<IntegrationOperation, 'security' | 'auth_schemes'> {
  const schemes = parseSchemes(o.authSchemes);
  if (schemes === null) return { auth_schemes: null };
  const security = Security.parse(o.security);
  const named = new Set((security ?? []).flat());
  return {
    security,
    auth_schemes: schemes.filter((s) => named.has(s.name)),
  };
}

const toOperation = (name: string, o: IntegrationOperationRecord): IntegrationOperation => ({
  ...toOperationSummary(o),
  integration: name,
  version: o.version,
  servers: [...o.servers],
  ...operationAuth(o),
  params_schema: JsonObject.parse(o.paramsSchema),
  output_schema: SchemaJson.parse(o.outputSchema),
  params_check: JsonObject.parse(o.paramsCheck),
  output_check: JsonObject.parse(o.outputCheck),
  defs: Object.fromEntries([...o.defs].map(([n, s]) => [n, SchemaJson.parse(s)])),
});

/** Diffs running at once in this process; each holds two versions' changed schemas in memory. */
export const MAX_CONCURRENT_DIFFS = 1;

/** Groups pinned steps by workflow, in the order read, marking those on a breaking operation. */
function affectedWorkflows(
  steps: readonly IntegrationPinnedStepRecord[],
  breakingOf: ReadonlyMap<string, boolean>,
): IntegrationDiff['workflows'] {
  const byId = new Map<string, IntegrationDiff['workflows'][number]>();
  for (const s of steps) {
    const step = {
      node_id: s.nodeId,
      operation: s.operation,
      breaking: breakingOf.get(s.operation) ?? false,
    };
    const seen = byId.get(s.workflowId);
    if (seen === undefined)
      byId.set(s.workflowId, {
        id: s.workflowId,
        name: s.workflowName,
        version: s.workflowVersion,
        // Read over every pinned step, so a workflow cut short still says whether it breaks.
        breaking: s.workflowBreaking,
        steps: [step],
      });
    else seen.steps.push(step);
  }
  return [...byId.values()];
}

function diffOperations(
  side: IntegrationDiffSideRecord,
  withAuth: boolean,
): Map<string, DiffOperation> {
  const out = new Map<string, DiffOperation>();
  for (const o of side.operations) {
    if (o.schemas === null) continue;
    out.set(o.id, {
      id: o.id,
      name: o.name,
      method: Method.parse(o.method),
      path: o.path,
      params_schema: JsonObject.parse(o.schemas.params),
      output_schema: SchemaJson.parse(o.schemas.output),
      ...(withAuth ? { security: o.security } : {}),
    });
  }
  return out;
}

const defsOf = (side: IntegrationDiffSideRecord): Record<string, unknown> =>
  Object.fromEntries([...side.defs].map(([n, s]): [string, unknown] => [n, SchemaJson.parse(s)]));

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
    tags: op.tags,
    security: op.security,
  }));
}

const busy = (message: string): Result<never> => ({
  ok: false,
  error: { code: 'rate_limited', message, retryAfterSeconds: BUSY_RETRY_SECONDS },
});

/**
 * Integrations imported from OpenAPI specs (REQ-493 part two, D-1293). The import runs on a
 * worker thread before any transaction opens; the write then locks the integration row, numbers
 * the version and stores it with its audit row in one transaction.
 */
export function createIntegrationService(deps: {
  readonly uow: UnitOfWork<IntegrationRepositories>;
  readonly importer: SpecImporter;
  readonly fetcher: SpecFetcher;
}): IntegrationService {
  const notFound = (what: string) => fail('not_found', `${what} not found`);
  let fetching = 0;
  let diffing = 0;

  /** The spec text and where it came from, or why there is none. */
  async function specText(
    body: PutIntegrationRequest,
  ): Promise<Result<{ readonly text: string; readonly sourceUrl: string | null }>> {
    if ('spec' in body) return ok({ text: body.spec, sourceUrl: null });
    // The contract checked this; null here would mean a body that skipped it.
    const sourceUrl = integrationSourceUrl(body.url);
    if (sourceUrl === null) throw new Error('a spec URL reached the service unchecked');
    if (fetching >= MAX_CONCURRENT_FETCHES)
      return busy(
        `${String(MAX_CONCURRENT_FETCHES)} spec fetches are already running; try again shortly`,
      );
    fetching += 1;
    try {
      const fetched = await deps.fetcher(body.url);
      if (!fetched.ok)
        return fail('spec_refused', fetched.message, [
          { code: fetched.code, path: 'url', message: fetched.message },
        ]);
      return ok({ text: fetched.text, sourceUrl });
    } finally {
      fetching -= 1;
    }
  }

  return {
    async put(name, body, source) {
      const got = await specText(body);
      if (!got.ok) return got;
      const { text: spec, sourceUrl } = got.value;
      // A refusal of fetched text names the field the caller sent.
      const path = sourceUrl === null ? 'spec' : 'url';
      const outcome = await deps.importer(spec);
      if (!outcome.ok) {
        if (outcome.code === 'import_busy') return busy(outcome.message);
        return fail('spec_refused', outcome.message, [
          { code: outcome.code, path, message: outcome.message },
        ]);
      }
      const imported = outcome.spec;
      if (imported.openapi.length > MAX_OPENAPI_LABEL) {
        const message = `openapi ${imported.openapi.slice(0, MAX_OPENAPI_LABEL)}… is not a version this importer reads`;
        return fail('spec_refused', message, [{ code: 'unsupported_version', path, message }]);
      }
      if (holdsUnstorable(imported)) {
        const message =
          'the spec holds a NUL character or an unpaired surrogate, which an integration cannot store';
        return fail('spec_refused', message, [{ code: 'invalid_document', path, message }]);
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
        const { version, currentSha256, currentAuthRecorded } = await integrations.reserve(name);
        let created = false;
        // The same text again still adds a version when the current one predates auth being kept.
        if (currentSha256 !== sha || !currentAuthRecorded) {
          await integrations.addVersion({
            name,
            version,
            openapi: imported.openapi,
            title: imported.title,
            apiVersion: imported.version,
            servers: imported.servers,
            specSha256: sha,
            sourceUrl,
            authSchemes: Object.entries(imported.auth_schemes).map(([n, scheme]) => ({
              name: n,
              scheme,
            })),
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
              source_url: sourceUrl,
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

    operation: (name, operationId, version) =>
      deps.uow.transaction(async ({ integrations }) => {
        const found = await integrations.operation(name, operationId, version);
        return found === null
          ? notFound(`operation ${operationId} of integration ${name}`)
          : ok(toOperation(name, found));
      }),

    async setMark(name, body, source) {
      const files: [field: 'light' | 'dark', text: string][] = [['light', body.light]];
      if (body.dark !== undefined && body.dark !== null) files.push(['dark', body.dark]);
      const clean: Partial<Record<'light' | 'dark', string>> = {};
      for (const [field, text] of files) {
        const res = sanitiseMark(text);
        if (!res.ok) {
          const message = `${field}: ${res.problem}`;
          return fail('invalid_mark', message, [{ code: 'invalid_mark', path: field, message }]);
        }
        clean[field] = res.svg;
      }
      const light = clean.light;
      if (light === undefined) throw new Error('a mark without its light file');
      const dark = clean.dark ?? null;
      // Over the stored text, so the same upload twice keeps the URL the browser cached.
      const sha256 = createHash('sha256')
        .update(JSON.stringify([light, dark]), 'utf8')
        .digest('hex');
      return deps.uow.transaction(async ({ integrations, audit }) => {
        if (!(await integrations.setMark(name, { light, dark, sha256 })))
          return notFound(`integration ${name}`);
        // REQ-215: what was stored, never the files.
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'integration_mark_set',
          targetType: 'integration',
          targetId: name,
          summary: {
            sha256,
            has_dark: dark !== null,
            light_bytes: Buffer.byteLength(light, 'utf8'),
            dark_bytes: dark === null ? null : Buffer.byteLength(dark, 'utf8'),
          },
        });
        return ok({ sha256, has_dark: dark !== null });
      });
    },

    removeMark: (name, source) =>
      deps.uow.transaction(async ({ integrations, audit }) => {
        if (!(await integrations.removeMark(name))) return notFound(`mark of integration ${name}`);
        await recordAudit(audit, source, {
          area: 'platform',
          action: 'integration_mark_removed',
          targetType: 'integration',
          targetId: name,
          summary: {},
        });
        return ok(null);
      }),

    markFile: (name, theme) =>
      deps.uow.transaction(async ({ integrations }) => {
        const mark = await integrations.mark(name);
        if (mark === null) return notFound(`mark of integration ${name}`);
        const svg = theme === 'dark' ? (mark.dark ?? mark.light) : mark.light;
        return ok({ svg, sha256: mark.sha256 });
      }),

    async diff(name, fromAsked, toAsked) {
      if (diffing >= MAX_CONCURRENT_DIFFS)
        return busy('a version diff is already running; try again shortly');
      diffing += 1;
      try {
        // Read inside the transaction, compare after it: the walk is CPU work and shouldn't hold a
        // pooled connection open. Versions are append-only, so nothing read can change after.
        const read = await deps.uow.transaction(async ({ integrations }) => {
          const current = await integrations.currentVersion(name);
          if (current === null) return notFound(`integration ${name}`);
          const to = toAsked ?? current;
          const from = fromAsked ?? to - 1;
          if (from < 1)
            return fail(
              'invalid_request',
              `version ${String(to)} has no earlier version to compare`,
            );
          const sides = await integrations.diffSides(name, from, to);
          if (sides === null)
            return notFound(`version ${String(from)} or ${String(to)} of integration ${name}`);
          return ok({ from, to, ...sides });
        });
        if (!read.ok) return read;
        const { from, to, before, after } = read.value;
        // Yield between pieces of work so a large diff doesn't hold other requests.
        const differ = createOperationDiffer(
          { before: defsOf(before), after: defsOf(after) },
          { pause: () => new Promise((resolve) => setImmediate(resolve)) },
        );
        // Security is compared only when both versions recorded it.
        const withAuth = before.authKnown && after.authKnown;
        const oldOps = diffOperations(before, withAuth);
        const newOps = diffOperations(after, withAuth);
        const oldIds = new Set(before.operations.map((o) => o.id));
        const newIds = new Set(after.operations.map((o) => o.id));
        const changed: IntegrationDiff['changed'] = [];
        for (const o of after.operations) {
          const was = oldOps.get(o.id);
          const now = newOps.get(o.id);
          if (was === undefined || now === undefined) continue;
          const d = await differ.diff(was, now);
          if (d !== null)
            changed.push({
              ...toOperationSummary(o),
              breaking: d.breaking,
              changes: d.changes.map((c) => ({ ...c })),
              truncated: d.truncated,
            });
        }
        const added = after.operations.filter((o) => !oldIds.has(o.id)).map(toOperationSummary);
        const removed = before.operations.filter((o) => !newIds.has(o.id)).map(toOperationSummary);
        // Steps pinned to the older version on what moving to the newer one would change.
        const breakingOf = new Map<string, boolean>([
          ...removed.map((o): [string, boolean] => [o.id, true]),
          ...changed.map((o): [string, boolean] => [o.id, o.breaking]),
        ]);
        const pinned = await deps.uow.transaction(async ({ integrations }) =>
          ok(
            await integrations.pinnedSteps(
              name,
              from,
              [...breakingOf.keys()],
              [...breakingOf].filter(([, breaking]) => breaking).map(([id]) => id),
              INTEGRATION_DIFF_STEPS_LISTED + 1,
            ),
          ),
        );
        if (!pinned.ok) return pinned;
        return ok({
          integration: name,
          from_version: from,
          to_version: to,
          breaking: removed.length > 0 || changed.some((c) => c.breaking),
          added,
          removed,
          changed,
          workflows: affectedWorkflows(
            pinned.value.slice(0, INTEGRATION_DIFF_STEPS_LISTED),
            breakingOf,
          ),
          workflows_truncated: pinned.value.length > INTEGRATION_DIFF_STEPS_LISTED,
        });
      } finally {
        diffing -= 1;
      }
    },
  };
}
