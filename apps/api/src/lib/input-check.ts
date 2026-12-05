import type { ErrorDetail } from '@relay/contract';
import { compileInputSchema, errorFieldPath } from '@relay/engine';

// The engine owns Ajv; the api only names its types through the engine's compile result.
type ValidateFunction = Extract<ReturnType<typeof compileInputSchema>, { ok: true }>['validate'];
type ErrorObject = NonNullable<ValidateFunction['errors']>[number];

/** Compiled schemas kept at most; past this the least recently used one is dropped. */
const CACHE_ENTRIES = 256;
/**
 * Generated validator source kept at most, in characters. An 8 KiB schema (the REQ-620 cap)
 * generates up to about 430k characters, so this keeps at least ~40 of the largest (D-1200).
 */
const CACHE_SOURCE_BUDGET = 16 * 1024 * 1024;
/** A field name longer than this is cut in the path, since it echoes the caller's own key. */
export const PATH_SEGMENT_MAX = 64;

export interface InputChecker {
  /**
   * Checks a trigger body against a serving version's `usage.input_schema` (REQ-622). Returns
   * the first problem, or nothing when it matches. Its path is `trigger.body.<field>`, as
   * templates name it.
   */
  check(
    workflowId: string,
    version: number,
    schema: Readonly<Record<string, unknown>>,
    body: Readonly<Record<string, unknown>>,
  ): readonly ErrorDetail[];
}

const cut = (segment: string): string =>
  segment.length > PATH_SEGMENT_MAX ? `${segment.slice(0, PATH_SEGMENT_MAX)}…` : segment;

function toDetail(err: ErrorObject, root: readonly string[]): ErrorDetail {
  return {
    code: 'input_invalid',
    path: [...root, ...errorFieldPath(err).map(cut)].join('.'),
    message: err.message ?? 'is invalid',
  };
}

interface Entry {
  readonly validate: ValidateFunction;
  readonly size: number;
}

export interface InputCheckerLimits {
  /** Compiled schemas kept at most (default 256). */
  readonly maxEntries?: number;
  /** Generated validator source kept at most, in characters (default 16 Mi). */
  readonly maxSourceChars?: number;
  /** Called once per compile; tests count cache misses with it. */
  readonly onCompile?: (key: string) => void;
  /** Where a problem's path starts: `trigger.body` by default, `form` for approval forms. */
  readonly root?: readonly string[];
}

export function createInputChecker(limits: InputCheckerLimits = {}): InputChecker {
  const maxEntries = limits.maxEntries ?? CACHE_ENTRIES;
  const maxSource = limits.maxSourceChars ?? CACHE_SOURCE_BUDGET;
  // A version is immutable (REQ-220), so (workflow, version) names one schema for good.
  const cache = new Map<string, Entry>();
  let total = 0;
  const root = limits.root ?? ['trigger', 'body'];
  const compiled = (key: string, schema: Readonly<Record<string, unknown>>): ValidateFunction => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit.validate;
    }
    // The input_schema grammar stops at the first error and checks each value against at most
    // one subschema, so a body's cost is linear in its size, however many fields fail (D-360).
    limits.onCompile?.(key);
    const res = compileInputSchema(schema);
    // Publish compiled this schema before the version could serve, so this is a broken row.
    if (!res.ok) throw new Error(`input_schema of ${key} no longer compiles: ${res.reason}`);
    const entry = { validate: res.validate, size: res.validate.toString().length };
    cache.set(key, entry);
    total += entry.size;
    for (const [oldKey, old] of cache) {
      if (cache.size <= maxEntries && total <= maxSource) break;
      if (oldKey === key) break;
      cache.delete(oldKey);
      total -= old.size;
    }
    return res.validate;
  };
  return {
    check(workflowId, version, schema, body) {
      const validate = compiled(`${workflowId}@${String(version)}`, schema);
      if (validate(body)) return [];
      return (validate.errors ?? []).slice(0, 1).map((err) => toDetail(err, root));
    },
  };
}
