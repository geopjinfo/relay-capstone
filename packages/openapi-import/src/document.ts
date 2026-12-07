import { jsonBytesUpTo, jsonDepthWithin } from '@relay/engine';
import { parseAllDocuments } from 'yaml';
import { OPENAPI_IMPORT_LIMITS as LIMITS } from './limits.js';
import { ImportRefusal } from './problems.js';

export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export type JsonObject = { readonly [key: string]: Json };

export function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return isObject(value);
}

/** Reads a spec as JSON when it starts with `{`, otherwise as one YAML 1.2 document. */
export function readDocument(text: string): JsonObject {
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxBytes) {
    throw new ImportRefusal('too_large', `the spec is over ${String(LIMITS.maxBytes)} bytes`);
  }
  // Editors on Windows save a byte-order mark, which JSON.parse refuses.
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const json = body.trimStart().startsWith('{');
  if (!json && Buffer.byteLength(body, 'utf8') > LIMITS.maxYamlBytes) {
    throw new ImportRefusal(
      'too_large',
      `a YAML spec is limited to ${String(LIMITS.maxYamlBytes)} bytes; send it as JSON, which can be up to ${String(LIMITS.maxBytes)}`,
    );
  }
  const value = json ? parseJson(body) : parseYaml(body);
  // Depth first: a self-referencing YAML alias makes a cycle, which only the depth walk ends.
  if (!jsonDepthWithin(value, LIMITS.maxDocumentDepth)) {
    throw new ImportRefusal(
      'too_deep',
      `the spec nests deeper than ${String(LIMITS.maxDocumentDepth)} levels`,
    );
  }
  // YAML aliases expand on read, so the parsed value can be far larger than the text.
  if (jsonBytesUpTo(value, LIMITS.maxBytes) > LIMITS.maxBytes) {
    throw new ImportRefusal('too_large', `the spec expands past ${String(LIMITS.maxBytes)} bytes`);
  }
  assertPlainJson(value);
  if (!isJsonObject(value))
    throw new ImportRefusal('invalid_document', 'the spec is not an object');
  return value;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ImportRefusal('invalid_document', `not valid JSON: ${message(err)}`);
  }
}

function parseYaml(text: string): unknown {
  const docs = parseAllDocuments(text, {
    version: '1.2',
    schema: 'core',
    merge: false,
    uniqueKeys: true,
    prettyErrors: false,
  });
  if (!Array.isArray(docs) || docs.length !== 1) {
    throw new ImportRefusal('invalid_document', 'a YAML spec must hold exactly one document');
  }
  const [doc] = docs;
  if (doc === undefined) throw new ImportRefusal('invalid_document', 'the YAML spec is empty');
  const [error] = doc.errors;
  if (error !== undefined) {
    throw new ImportRefusal('invalid_document', `not valid YAML: ${error.message}`);
  }
  try {
    // The alias cap stops a "billion laughs" document before it expands.
    const value: unknown = doc.toJS({ maxAliasCount: LIMITS.maxYamlAliases });
    return value;
  } catch (err) {
    throw new ImportRefusal('invalid_document', `the YAML spec can't be read: ${message(err)}`);
  }
}

/** Refuses anything JSON can't hold, such as YAML's `.inf` and `.nan`. */
function assertPlainJson(root: unknown): asserts root is Json {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'number' && !Number.isFinite(v)) {
      throw new ImportRefusal('invalid_document', 'the spec holds a number JSON cannot represent');
    }
    if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (isObject(v)) {
      for (const item of Object.values(v)) stack.push(item);
    } else if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) {
      throw new ImportRefusal('invalid_document', 'the spec holds a value JSON cannot represent');
    }
  }
}

/** The first `max` UTF-16 units, one fewer when that would split a surrogate pair. */
export function cut(text: string, max: number): string {
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

export function clip(value: unknown, max = 120): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${cut(text, max)}…` : text;
}

function message(err: unknown): string {
  return clip(err instanceof Error ? err.message : String(err), 200);
}
