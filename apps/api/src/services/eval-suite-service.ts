import type { ErrorDetail } from '@relay/contract';
import type {
  AuditRepository,
  EvalSuite,
  EvalSuiteRepository,
  EvalSuiteSummary,
  NewEvalSuite,
  PromptRepository,
  UnitOfWork,
} from '@relay/db';
import { compileOutputSchema } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { promptHash } from '../lib/prompt-hash.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export type { EvalSuite, EvalSuiteSummary, NewEvalSuite } from '@relay/db';

/** The most suites a workspace keeps, versions a suite keeps, and versions one read lists. */
export const EVAL_SUITE_LIMIT = 100;
export const EVAL_SUITE_VERSION_LIMIT = 1000;
const VERSIONS_LISTED = 200;
/** Bounds what one compile of a caller's schema can cost. */
const OUTPUT_SCHEMA_MAX_BYTES = 16 * 1024;

export interface EvalSuiteRepos {
  readonly evalSuites: EvalSuiteRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
  readonly prompts: Pick<PromptRepository, 'bodiesByHash'>;
}

/** A save's prompt: its text, or a registry version's sha256 to freeze in (REQ-500, REQ-282). */
export type EvalSuitePrompt = string | { readonly $prompt: string };

export type EvalSuiteInput = Omit<NewEvalSuite, 'prompt'> & { readonly prompt: EvalSuitePrompt };

/** What a save did: a new version, or the newest one again when nothing changed. */
export interface EvalSuiteSaved {
  readonly created: boolean;
  readonly suite: EvalSuite;
}

/** A workspace's eval suites (REQ-283, D-1671). */
export interface EvalSuiteService {
  list(): Promise<Result<readonly EvalSuiteSummary[]>>;
  latest(name: string): Promise<Result<EvalSuite>>;
  version(name: string, version: number): Promise<Result<EvalSuite>>;
  versions(name: string): Promise<Result<readonly EvalSuiteSummary[]>>;
  save(
    name: string,
    expectedVersion: number,
    suite: EvalSuiteInput,
    source: AuditSource,
  ): Promise<Result<EvalSuiteSaved>>;
}

const badRef = <T>(message: string): Result<T> =>
  fail('invalid_prompt_ref', message, [{ code: 'invalid_prompt_ref', path: 'prompt', message }]);

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Key-sorted JSON, since jsonb hands objects back in its own key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const sameSuite = (a: NewEvalSuite, b: NewEvalSuite): boolean =>
  a.prompt === b.prompt &&
  a.model === b.model &&
  canonical(a.outputSchema) === canonical(b.outputSchema) &&
  canonical(a.cases) === canonical(b.cases);

/**
 * Expected fields the schema can never produce: one it doesn't declare, or a value outside its
 * enum. Either would fail every run, so the save is refused rather than measured as a miss.
 */
export function caseIssues(suite: NewEvalSuite): ErrorDetail[] {
  const props = suite.outputSchema['properties'];
  const declared = isObject(props) ? props : {};
  const issues: ErrorDetail[] = [];
  suite.cases.forEach((c, i) => {
    for (const [field, value] of Object.entries(c.expected)) {
      const path = `cases.${String(i)}.expected.${field}`;
      const prop = Object.hasOwn(declared, field) ? declared[field] : undefined;
      if (!isObject(prop)) {
        issues.push({
          code: 'invalid_eval_case',
          path,
          message: `"${field}" is not a property output_schema declares`,
        });
        continue;
      }
      const values = prop['enum'];
      if (Array.isArray(values) && !values.some((v) => canonical(v) === canonical(value))) {
        issues.push({
          code: 'invalid_eval_case',
          path,
          message: `${JSON.stringify(value)} is not one of the enum values of "${field}"`,
        });
      }
    }
  });
  return issues;
}

const notFound = <T>(name: string): Result<T> => fail('not_found', `eval suite ${name} not found`);

export function createEvalSuiteService(deps: {
  readonly uow: UnitOfWork<EvalSuiteRepos>;
  /** RELAY_PROMPT_REGISTRY: a save's prompt may name a registry version by its sha256. */
  readonly promptRegistry?: boolean;
}): EvalSuiteService {
  return {
    async list() {
      return deps.uow.transaction(async ({ evalSuites }) =>
        ok(await evalSuites.listCurrent(EVAL_SUITE_LIMIT)),
      );
    },

    async latest(name) {
      return deps.uow.transaction(async ({ evalSuites }): Promise<Result<EvalSuite>> => {
        const suite = await evalSuites.latest(name);
        return suite === null ? notFound(name) : ok(suite);
      });
    },

    async version(name, version) {
      return deps.uow.transaction(async ({ evalSuites }): Promise<Result<EvalSuite>> => {
        const suite = await evalSuites.version(name, version);
        return suite === null
          ? fail('not_found', `eval suite ${name} has no version ${String(version)}`)
          : ok(suite);
      });
    },

    async versions(name) {
      return deps.uow.transaction(
        async ({ evalSuites }): Promise<Result<readonly EvalSuiteSummary[]>> => {
          const list = await evalSuites.versions(name, VERSIONS_LISTED);
          return list.length === 0 ? notFound(name) : ok(list);
        },
      );
    },

    async save(name, expectedVersion, input, source) {
      const ref = typeof input.prompt === 'string' ? undefined : input.prompt.$prompt;
      if (ref !== undefined && deps.promptRegistry !== true) {
        return badRef('prompt references need the prompt registry (RELAY_PROMPT_REGISTRY)');
      }
      // Checked before the transaction, so a bad suite never waits on the suite lock; none of
      // these checks reads the prompt.
      const checked: NewEvalSuite = { ...input, prompt: '' };
      const schemaBytes = Buffer.byteLength(JSON.stringify(checked.outputSchema), 'utf8');
      if (schemaBytes > OUTPUT_SCHEMA_MAX_BYTES) {
        const message = `output_schema is ${String(schemaBytes)} bytes; at most ${String(OUTPUT_SCHEMA_MAX_BYTES)}`;
        return fail('invalid_output_schema', message, [
          { code: 'invalid_output_schema', path: 'output_schema', message },
        ]);
      }
      const compiled = compileOutputSchema(checked.outputSchema);
      if (!compiled.ok) {
        return fail('invalid_output_schema', `output_schema does not compile: ${compiled.reason}`, [
          { code: 'invalid_output_schema', path: 'output_schema', message: compiled.reason },
        ]);
      }
      const issues = caseIssues(checked);
      if (issues.length > 0) {
        return fail(
          'invalid_eval_case',
          'a case expects what output_schema can never produce',
          issues,
        );
      }
      return deps.uow.transaction(
        async ({ evalSuites, audit, prompts }): Promise<Result<EvalSuiteSaved>> => {
          let prompt: string;
          if (typeof input.prompt === 'string') {
            prompt = input.prompt;
          } else {
            const hash = input.prompt.$prompt;
            // The text is frozen into the version, as publish does: a newer registry version
            // never changes a saved suite, and runs never read the registry.
            const body = (await prompts.bodiesByHash([hash])).get(hash);
            if (body === undefined) return badRef(`no prompt in the workspace has hash ${hash}`);
            if (promptHash(body) !== hash) {
              return badRef(`the stored prompt for ${hash} does not hash to it`);
            }
            prompt = body;
          }
          const suite: NewEvalSuite = { ...input, prompt };
          await evalSuites.lock();
          const latest = await evalSuites.latest(name);
          const current = latest?.version ?? 0;
          if (latest !== null && sameSuite(latest, suite)) {
            return ok({ created: false, suite: latest });
          }
          if (current !== expectedVersion) {
            return fail(
              'eval_suite_version_conflict',
              `The suite changed since that version; the latest is ${String(current)}`,
              [{ code: 'latest_version', path: 'expectedVersion', message: String(current) }],
            );
          }
          if (latest === null && (await evalSuites.countSuites()) >= EVAL_SUITE_LIMIT) {
            return fail(
              'eval_suite_limit_reached',
              `The workspace already keeps ${String(EVAL_SUITE_LIMIT)} eval suites`,
            );
          }
          if (current >= EVAL_SUITE_VERSION_LIMIT) {
            return fail(
              'eval_suite_version_limit_reached',
              `The suite has reached its ${String(EVAL_SUITE_VERSION_LIMIT)}-version limit; save it under a new name`,
            );
          }
          const saved = await evalSuites.insert(name, current + 1, suite, source.actorId);
          await recordAudit(audit, source, {
            area: 'platform',
            action: 'eval_suite_saved',
            targetType: 'eval_suite',
            targetId: name,
            summary: {
              name,
              version: saved.version,
              model: saved.model,
              case_count: saved.caseCount,
              ...(ref === undefined ? {} : { prompt_ref: ref }),
            },
          });
          return ok({ created: true, suite: saved });
        },
      );
    },
  };
}
