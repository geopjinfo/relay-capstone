import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';

/** Ajv for draft 2020-12, shared by the publish check and the AI node so both read a schema the same way. */
export function createAjv(
  opts: { readonly validateSchema?: boolean; readonly allErrors?: boolean } = {},
): Ajv2020 {
  // strictSchema rejects unknown keywords (a typo like "requried"); strictTypes and strictTuples are off, since they only warn about legal schemas.
  const ajv = new Ajv2020({
    allErrors: opts.allErrors ?? true,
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

// input_schema runs on untrusted bodies in the api, so its cost must be bounded by its own size
// times the body's (D-360). Refused: regexes (the native RegExp has no backtracking limit),
// uniqueItems (pairwise over objects), and every reference keyword, so a schema is a finite tree
// that can't revisit a value through a cycle or a shared definition.
const INPUT_SCHEMA_REFUSED = [
  'pattern',
  'patternProperties',
  'uniqueItems',
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
  '$defs',
  'definitions',
  '$id',
  '$anchor',
  '$dynamicAnchor',
] as const;

/**
 * Compiles a workflow's `usage.input_schema` (REQ-620): the output-schema rules, plus a root
 * `type: "object"`, since `trigger.body` is always a JSON object and any other root can't match.
 * The keywords in INPUT_SCHEMA_REFUSED are removed from this Ajv, so strict mode refuses them as
 * unknown keywords wherever they sit in keyword position.
 * `enum`, `const`, `format` and length limits cover routing needs without one.
 *
 * `forRequests` is for checking trigger bodies against a schema publish already accepted
 * (REQ-622): it skips the meta-schema check and stops at the first error, so a large body that
 * fails everywhere costs no more than one that fails once (D-362).
 */
export function compileInputSchema(
  schema: Readonly<Record<string, unknown>>,
  opts: { readonly forRequests?: boolean } = {},
): CompiledSchema {
  if (schema.type !== 'object') {
    return { ok: false, reason: 'the root of input_schema must be {"type": "object"}' };
  }
  if (opts.forRequests === true) return compileRestricted(schema, false);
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
  return compileRestricted(schema, true);
}

function compileRestricted(
  schema: Readonly<Record<string, unknown>>,
  allErrors: boolean,
): CompiledSchema {
  const ajv = createAjv({ validateSchema: false, allErrors });
  for (const keyword of INPUT_SCHEMA_REFUSED) ajv.removeKeyword(keyword);
  let validate: ValidateFunction;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const refused = INPUT_SCHEMA_REFUSED.some((k) => reason.includes(`"${k}"`));
    return refused
      ? {
          ok: false,
          reason: `${reason}: input_schema can't use ${INPUT_SCHEMA_REFUSED.join(', ')}; write the shape out with type, properties, enum, const, format and length limits`,
        }
      : { ok: false, reason };
  }
  if ('$async' in validate && validate.$async === true) {
    return { ok: false, reason: 'async schemas ($async) are not supported' };
  }
  return { ok: true, validate };
}

/** The largest input_schema and example input, as compact JSON (D-360). */
export const INPUT_SCHEMA_MAX_BYTES = 8 * 1024;
export const USAGE_EXAMPLE_MAX_BYTES = 16 * 1024;

/**
 * Compact JSON size in bytes, counted without recursion so a deeply nested value can't overflow
 * the stack. Stops counting once past `limit` and returns `limit + 1`.
 */
export function jsonBytesUpTo(value: unknown, limit: number): number {
  const enc = new TextEncoder();
  const stack: unknown[] = [value];
  let total = 0;
  while (stack.length > 0 && total <= limit) {
    const v = stack.pop();
    if (v === null || typeof v !== 'object') {
      total += enc.encode(JSON.stringify(v)).length;
    } else if (Array.isArray(v)) {
      total += 2 + Math.max(v.length - 1, 0);
      for (const item of v) stack.push(item);
    } else {
      const entries = Object.entries(v);
      total += 2 + Math.max(entries.length - 1, 0);
      for (const [k, item] of entries) {
        total += enc.encode(JSON.stringify(k)).length + 1;
        stack.push(item);
      }
    }
  }
  return Math.min(total, limit + 1);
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
