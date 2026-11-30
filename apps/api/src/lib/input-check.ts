import type { ErrorDetail } from '@relay/contract';
import { compileInputSchema, errorFieldPath } from '@relay/engine';

// The engine owns Ajv; the api only names its types through the engine's compile result.
type ValidateFunction = Extract<ReturnType<typeof compileInputSchema>, { ok: true }>['validate'];
type ErrorObject = NonNullable<ValidateFunction['errors']>[number];

/** The most problems one refusal lists; a body can fail every property at once. */
export const INPUT_ERROR_LIMIT = 20;

/** Compiled schemas kept; past this the least recently used one is dropped and recompiled later. */
const CACHE_SIZE = 256;

export interface InputChecker {
  /**
   * Checks a trigger body against a serving version's `usage.input_schema` (REQ-622). Returns
   * the problems, empty when it matches. Paths are `trigger.body.<field>`, as templates name them.
   */
  check(
    workflowId: string,
    version: number,
    schema: Readonly<Record<string, unknown>>,
    body: Readonly<Record<string, unknown>>,
  ): readonly ErrorDetail[];
}

function toDetail(err: ErrorObject): ErrorDetail {
  return {
    code: 'input_invalid',
    path: ['trigger', 'body', ...errorFieldPath(err)].join('.'),
    message: err.message ?? 'is invalid',
  };
}

export function createInputChecker(): InputChecker {
  // A version is immutable (REQ-220), so (workflow, version) names one schema for good.
  const cache = new Map<string, ValidateFunction>();
  const compiled = (key: string, schema: Readonly<Record<string, unknown>>): ValidateFunction => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const res = compileInputSchema(schema);
    // Publish compiled this schema before the version could serve, so this is a broken row.
    if (!res.ok) throw new Error(`input_schema of ${key} no longer compiles: ${res.reason}`);
    cache.set(key, res.validate);
    if (cache.size > CACHE_SIZE) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
    return res.validate;
  };
  return {
    check(workflowId, version, schema, body) {
      const validate = compiled(`${workflowId}@${String(version)}`, schema);
      if (validate(body)) return [];
      return (validate.errors ?? []).slice(0, INPUT_ERROR_LIMIT).map(toDetail);
    },
  };
}
