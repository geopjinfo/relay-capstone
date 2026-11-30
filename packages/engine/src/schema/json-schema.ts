import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';

/** Ajv for draft 2020-12, shared by the publish check and the AI node so both read a schema the same way. */
export function createAjv(): Ajv2020 {
  // strictSchema rejects unknown keywords (a typo like "requried"); strictTypes and strictTuples are off, since they only warn about legal schemas.
  const ajv = new Ajv2020({
    allErrors: true,
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
  });
  // ajv-formats is CommonJS; under NodeNext its default import is the module, which carries the plugin as .default.
  addFormats.default(ajv);
  return ajv;
}

export type CompiledSchema =
  | { readonly ok: true; readonly validate: ValidateFunction }
  | { readonly ok: false; readonly reason: string };

/**
 * Compiles an `output_schema` the one way publish and the AI node both accept it (D-054, D-085).
 * A `$async` schema is refused: its validator returns a Promise, which reads as truthy, so a
 * caller expecting a boolean would accept every reply.
 */
export function compileOutputSchema(schema: Readonly<Record<string, unknown>>): CompiledSchema {
  let validate: ValidateFunction;
  try {
    // A fresh instance per schema, so two schemas reusing one $id don't collide in Ajv's cache.
    validate = createAjv().compile(schema);
  } catch (err) {
    // Ajv's compile throws only for a schema it can't use, which is exactly what this reports.
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if ('$async' in validate && validate.$async === true) {
    return { ok: false, reason: 'async schemas ($async) are not supported' };
  }
  return { ok: true, validate };
}

// Keywords whose value is a regular expression Ajv runs with the native RegExp, which has no
// backtracking limit. input_schema runs against untrusted bodies in the api (D-360).
const REGEX_KEYWORDS = new Set(['pattern', 'patternProperties']);

/** The first regex keyword anywhere in a schema, as a dotted path, or null. */
function findRegexKeyword(value: unknown, path: readonly string[]): string | null {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const found = findRegexKeyword(item, [...path, String(i)]);
      if (found !== null) return found;
    }
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, child] of Object.entries(value)) {
    // Under `properties` the keys are field names, so a field called "pattern" is fine.
    const isFieldMap = path.at(-1) === 'properties' || path.at(-1) === '$defs';
    if (!isFieldMap && REGEX_KEYWORDS.has(key)) return [...path, key].join('.');
    const found = findRegexKeyword(child, [...path, key]);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Compiles a workflow's `usage.input_schema` (REQ-620): the output-schema rules, plus a root
 * `type: "object"`, since `trigger.body` is always a JSON object and any other root can't match,
 * and no `pattern` or `patternProperties`, since a catastrophic regex on a request body would
 * block the api. `enum`, `const`, `format`, lengths and types cover routing needs without one.
 */
export function compileInputSchema(schema: Readonly<Record<string, unknown>>): CompiledSchema {
  if (schema.type !== 'object') {
    return { ok: false, reason: 'the root of input_schema must be {"type": "object"}' };
  }
  const regex = findRegexKeyword(schema, []);
  if (regex !== null) {
    return {
      ok: false,
      reason: `${regex}: regular expressions are not allowed in input_schema; use enum, const, format or length limits`,
    };
  }
  return compileOutputSchema(schema);
}

/**
 * The field an Ajv error is about, as path segments under the checked value. Ajv reports a
 * missing, extra or badly named property on its parent; this names the property itself.
 */
export function errorFieldPath(err: ErrorObject): string[] {
  const parts =
    err.instancePath === ''
      ? []
      : err.instancePath
          .slice(1)
          .split('/')
          .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
  const params: Readonly<Record<string, unknown>> = err.params;
  for (const key of [
    'missingProperty',
    'additionalProperty',
    'unevaluatedProperty',
    'propertyName',
  ]) {
    const named = params[key];
    if (typeof named === 'string') return [...parts, named];
  }
  return parts;
}
