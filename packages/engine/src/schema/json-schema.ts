import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';

/** Ajv for draft 2020-12, shared by the publish check and the AI node so both read a schema the same way. */
export function createAjv(opts: { readonly validateSchema?: boolean } = {}): Ajv2020 {
  // strictSchema rejects unknown keywords (a typo like "requried"); strictTypes and strictTuples are off, since they only warn about legal schemas.
  const ajv = new Ajv2020({
    allErrors: true,
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
    ...(opts.validateSchema === false ? { validateSchema: false } : {}),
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

// Keywords whose check can take far longer than the body's size suggests: Ajv runs pattern and
// patternProperties with the native RegExp (no backtracking limit), and uniqueItems on objects
// compares every pair. input_schema runs on untrusted bodies in the api (D-360).
const INPUT_SCHEMA_REFUSED = ['pattern', 'patternProperties', 'uniqueItems'] as const;

/**
 * Compiles a workflow's `usage.input_schema` (REQ-620): the output-schema rules, plus a root
 * `type: "object"`, since `trigger.body` is always a JSON object and any other root can't match.
 * The keywords in INPUT_SCHEMA_REFUSED are removed from this Ajv, so strict mode refuses them as
 * unknown keywords wherever they sit in keyword position.
 * `enum`, `const`, `format` and length limits cover routing needs without one.
 */
export function compileInputSchema(schema: Readonly<Record<string, unknown>>): CompiledSchema {
  if (schema.type !== 'object') {
    return { ok: false, reason: 'the root of input_schema must be {"type": "object"}' };
  }
  // The draft 2020-12 meta-schema itself uses `pattern`, so the meta check runs on a full Ajv
  // first, and the restricted one compiles without re-checking against the meta-schema.
  const meta = createAjv();
  try {
    if (meta.validateSchema(schema) !== true) {
      return { ok: false, reason: `schema is invalid: ${meta.errorsText(meta.errors)}` };
    }
  } catch (err) {
    // An unknown $schema throws rather than failing validation.
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const ajv = createAjv({ validateSchema: false });
  for (const keyword of INPUT_SCHEMA_REFUSED) ajv.removeKeyword(keyword);
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return /pattern|uniqueItems/.test(reason)
      ? {
          ok: false,
          reason: `${reason}: pattern, patternProperties and uniqueItems are not allowed in input_schema; use enum, const, format or length limits`,
        }
      : { ok: false, reason };
  }
  if ('$async' in validate && validate.$async === true) {
    return { ok: false, reason: 'async schemas ($async) are not supported' };
  }
  return { ok: true, validate };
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
