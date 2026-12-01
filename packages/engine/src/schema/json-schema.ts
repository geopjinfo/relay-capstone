import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import addFormats, { type FormatName } from 'ajv-formats';

/** Ajv for draft 2020-12, shared by the publish check and the AI node so both read a schema the same way. */
export function createAjv(
  opts: {
    readonly allErrors?: boolean;
    readonly formats?: readonly FormatName[];
    /** Own properties only, so `constructor` or `toString` in a body isn't read off the prototype. */
    readonly ownProperties?: boolean;
    /** Decimal places multipleOf compares to, so 0.07 is a multiple of 0.01. */
    readonly multipleOfPrecision?: number;
  } = {},
): Ajv2020 {
  // strictSchema rejects unknown keywords (a typo like "requried"); strictTypes and strictTuples are off, since they only warn about legal schemas.
  const ajv = new Ajv2020({
    allErrors: opts.allErrors ?? true,
    ...(opts.ownProperties === true ? { ownProperties: true } : {}),
    ...(opts.multipleOfPrecision === undefined
      ? {}
      : { multipleOfPrecision: opts.multipleOfPrecision }),
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
  });
  // ajv-formats is CommonJS; under NodeNext its default import is the module, which carries the plugin as .default.
  if (opts.formats === undefined) addFormats.default(ajv);
  else addFormats.default(ajv, [...opts.formats]);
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

// input_schema runs on untrusted bodies in the api, so it is a small grammar, not all of JSON
// Schema (D-360). Each value in a body is checked against at most one subschema: there are no
// combinators (allOf, anyOf, oneOf, not, if), no references, no regexes and no pairwise checks,
// and each keyword costs a bounded amount per value. So a check is linear in the body.
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array']);
/** Formats with a linear check; ajv-formats' `url` backtracks quadratically, so it isn't here. */
export const INPUT_SCHEMA_FORMATS: readonly FormatName[] = [
  'date',
  'time',
  'date-time',
  'duration',
  'email',
  'hostname',
  'ipv4',
  'ipv6',
  'uri',
  'uuid',
];
const FORMAT_SET: ReadonlySet<string> = new Set(INPUT_SCHEMA_FORMATS);
const COUNT_KEYWORDS = new Set([
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
]);
const NUMBER_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
]);
const NOTE_KEYWORDS = new Set(['title', 'description', '$comment']);
const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';
// A UTF-16 half with no partner; with the u flag a valid pair reads as one code point instead.
const LONE_SURROGATE = /\p{Cs}/u;
/** Keywords input_schema may use, for the error message. */
export const INPUT_SCHEMA_KEYWORDS = [
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'format',
  ...COUNT_KEYWORDS,
  ...NUMBER_KEYWORDS,
  ...NOTE_KEYWORDS,
] as const;
/** Bounds on one subschema, so each value's check is a bounded amount of work. */
export const INPUT_SCHEMA_LIMITS = Object.freeze({
  depth: 16,
  properties: 100,
  enum: 100,
});

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isScalar = (v: unknown): boolean =>
  v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);

/** The first way `schema` leaves the input_schema grammar, as `<path>: <reason>`, or null. */
function grammarProblem(schema: unknown, path: string, depth: number): string | null {
  if (depth > INPUT_SCHEMA_LIMITS.depth) {
    return `${path}: nested more than ${String(INPUT_SCHEMA_LIMITS.depth)} levels`;
  }
  if (!isRecord(schema)) {
    return `${path}: a subschema must be an object`;
  }
  for (const [key, value] of Object.entries(schema)) {
    const at = `${path}/${key}`;
    if (NOTE_KEYWORDS.has(key)) {
      if (typeof value !== 'string') return `${at}: must be a string`;
    } else if (COUNT_KEYWORDS.has(key)) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        return `${at}: must be a whole number`;
      }
    } else if (NUMBER_KEYWORDS.has(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${at}: must be a number`;
      if (key === 'multipleOf' && value <= 0) return `${at}: must be greater than 0`;
    } else if (key === '$schema' && depth === 1) {
      if (value !== DRAFT_2020_12) return `${at}: only ${DRAFT_2020_12} is accepted`;
    } else if (key === 'type') {
      const types = Array.isArray(value) ? value : [value];
      if (types.length === 0 || !types.every((t) => typeof t === 'string' && SCALAR_TYPES.has(t))) {
        return `${at}: must name JSON types`;
      }
      if (new Set(types).size !== types.length) return `${at}: names a type twice`;
    } else if (key === 'format') {
      if (typeof value !== 'string' || !FORMAT_SET.has(value)) {
        return `${at}: format must be one of ${INPUT_SCHEMA_FORMATS.join(', ')}`;
      }
    } else if (key === 'enum') {
      if (!Array.isArray(value) || value.length === 0 || !value.every(isScalar)) {
        return `${at}: enum must list strings, numbers, booleans or null`;
      }
      if (value.length > INPUT_SCHEMA_LIMITS.enum) {
        return `${at}: enum lists at most ${String(INPUT_SCHEMA_LIMITS.enum)} values`;
      }
    } else if (key === 'const') {
      if (!isScalar(value)) return `${at}: const must be a string, number, boolean or null`;
    } else if (key === 'required') {
      if (!Array.isArray(value) || !value.every((n) => typeof n === 'string')) {
        return `${at}: required must list property names`;
      }
      if (new Set(value).size !== value.length) return `${at}: names a property twice`;
      if (value.length > INPUT_SCHEMA_LIMITS.properties) {
        return `${at}: required lists at most ${String(INPUT_SCHEMA_LIMITS.properties)} names`;
      }
    } else if (key === 'properties') {
      if (!isRecord(value)) {
        return `${at}: properties must be an object`;
      }
      const entries = Object.entries(value);
      if (entries.length > INPUT_SCHEMA_LIMITS.properties) {
        return `${at}: at most ${String(INPUT_SCHEMA_LIMITS.properties)} properties`;
      }
      for (const [name, sub] of entries) {
        // Ajv builds a URI from each name and throws URIError, without a path, on a lone surrogate.
        if (LONE_SURROGATE.test(name)) return `${at}: a property name is not well-formed Unicode`;
        const problem = grammarProblem(sub, `${at}/${name}`, depth + 1);
        if (problem !== null) return problem;
      }
    } else if (key === 'additionalProperties') {
      if (typeof value !== 'boolean') {
        const problem = grammarProblem(value, at, depth + 1);
        if (problem !== null) return problem;
      }
    } else if (key === 'items') {
      const problem = grammarProblem(value, at, depth + 1);
      if (problem !== null) return problem;
    } else {
      return `${at}: input_schema can't use "${key}"; it allows ${INPUT_SCHEMA_KEYWORDS.join(', ')}`;
    }
  }
  return null;
}

/**
 * Compiles a workflow's `usage.input_schema` (REQ-620): a grammar of type, properties, required,
 * additionalProperties, items, enum, const, format and size limits, with an object root, since
 * `trigger.body` is always a JSON object. Anything else is refused with the path that leaves it.
 * Errors stop at the first one, so a body that fails everywhere costs no more than one that
 * passes (D-360).
 */
export function compileInputSchema(schema: Readonly<Record<string, unknown>>): CompiledSchema {
  if (schema.type !== 'object') {
    return { ok: false, reason: 'the root of input_schema must be {"type": "object"}' };
  }
  const problem = grammarProblem(schema, '#', 1);
  if (problem !== null) return { ok: false, reason: problem };
  // The grammar should leave Ajv nothing to refuse; strict mode stays on as a second check.
  const ajv = createAjv({
    allErrors: false,
    formats: INPUT_SCHEMA_FORMATS,
    ownProperties: true,
    multipleOfPrecision: 9,
  });
  try {
    return { ok: true, validate: ajv.compile(schema) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** The largest input_schema and example input, as compact JSON (D-360). */
export const INPUT_SCHEMA_MAX_BYTES = 8 * 1024;
export const USAGE_EXAMPLE_MAX_BYTES = 16 * 1024;
/** The deepest nesting of arrays and objects in either, counting the root (D-360). */
export const USAGE_JSON_MAX_DEPTH = 64;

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
 * Whether no array or object in `value` sits more than `max` containers deep, checked without
 * recursion. The byte cap alone allows thousands of levels, which overflow JSON.stringify.
 */
export function jsonDepthWithin(value: unknown, max: number): boolean {
  const stack: { readonly v: unknown; readonly depth: number }[] = [{ v: value, depth: 0 }];
  while (stack.length > 0) {
    const top = stack.pop();
    if (top === undefined || top.v === null || typeof top.v !== 'object') continue;
    const depth = top.depth + 1;
    if (depth > max) return false;
    for (const item of Array.isArray(top.v) ? top.v : Object.values(top.v)) {
      stack.push({ v: item, depth });
    }
  }
  return true;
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
