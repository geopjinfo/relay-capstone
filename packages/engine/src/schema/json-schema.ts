import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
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

/**
 * Compiles a workflow's `usage.input_schema` (REQ-620): the output-schema rules, plus a root
 * `type: "object"`, since `trigger.body` is always a JSON object and any other root can't match.
 */
export function compileInputSchema(schema: Readonly<Record<string, unknown>>): CompiledSchema {
  if (schema.type !== 'object') {
    return { ok: false, reason: 'the root of input_schema must be {"type": "object"}' };
  }
  return compileOutputSchema(schema);
}
