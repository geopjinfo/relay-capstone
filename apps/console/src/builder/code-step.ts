import type { DataField, DataSource } from './data-sources.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Deep enough for an order with line items; past it a value is typed as a whole, untyped.
const MAX_DEPTH = 6;
// Inferred from a sample, so a sample with thousands of keys still gives a schema a person reads.
const MAX_KEYS = 100;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

const own = (o: Json, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

function merge(a: Json, b: Json): Json {
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  const types = [a['type'], b['type']];
  if (types.every((t) => t === 'integer' || t === 'number')) return { type: 'number' };
  if (a['type'] === 'object' && b['type'] === 'object') {
    const pa = isObject(a['properties']) ? a['properties'] : {};
    const pb = isObject(b['properties']) ? b['properties'] : {};
    const keys = [...new Set([...Object.keys(pa), ...Object.keys(pb)])];
    const properties = Object.fromEntries(
      keys.map((k) => {
        const x = own(pa, k);
        const y = own(pb, k);
        return [k, isObject(x) && isObject(y) ? merge(x, y) : isObject(x) ? x : y];
      }),
    );
    // Required only where every item has it.
    const ra = Array.isArray(a['required']) ? a['required'] : [];
    const rb = Array.isArray(b['required']) ? b['required'] : [];
    const required = ra.filter((k) => rb.includes(k));
    // Strict unless either side came from a cut sample, so item order can't loosen it.
    const open = a['additionalProperties'] === true || b['additionalProperties'] === true;
    return { type: 'object', properties, required, additionalProperties: open };
  }
  return {};
}

/**
 * A JSON Schema (2020-12) that a sample output passes, for a code step's `output_schema`
 * (REQ-498): objects list every key as required with no extras, arrays merge their items, and
 * integers widen to numbers when items disagree. It is a starting point the author edits, so it
 * stays plain: no formats, enums or bounds read into one example.
 */
export function inferSchema(value: unknown, depth = 0): Json {
  const type = typeOf(value);
  if (type === 'undefined' || depth >= MAX_DEPTH) return {};
  if (isObject(value)) {
    const keys = Object.keys(value).slice(0, MAX_KEYS);
    const cut = Object.keys(value).length > MAX_KEYS;
    return {
      type: 'object',
      properties: Object.fromEntries(keys.map((k) => [k, inferSchema(value[k], depth + 1)])),
      required: keys,
      // A cut sample can't say what else is allowed, so it leaves the door open.
      additionalProperties: cut,
    };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_KEYS).map((v) => inferSchema(v, depth + 1));
    const first = items[0];
    if (first === undefined) return { type: 'array' };
    return { type: 'array', items: items.slice(1).reduce(merge, first) };
  }
  return { type };
}

/** One key of the code's `input`, as the editor hints it: `input.order_id`, where it comes from. */
export interface InputHint {
  readonly key: string;
  /** "Trigger › Order id", or null when the value isn't one whole reference. */
  readonly from: string | null;
  /**
   * The JSON type the code receives, from the last simulated run; null before one. An example
   * can't say: it is one line of text, so `12` may be a number or a string.
   */
  readonly type: string | null;
  readonly sample?: string;
  /** A string that isn't one whole reference: it renders as text. */
  readonly text: boolean;
}

const WHOLE_REF = /^\{\{\s*([^{}\s]+)\s*\}\}$/;

function findField(
  sources: readonly DataSource[],
  path: string,
): { source: DataSource; field: DataField } | null {
  for (const source of sources) {
    const field = source.fields.find((f) => f.path === path);
    if (field !== undefined) return { source, field };
  }
  return null;
}

/**
 * What the code's `input` holds, key by key (REQ-498). A value that is one whole `{{path}}` keeps
 * the looked-up value's JSON type in the sandbox (D-955), so it names the field it reads; other
 * strings render as text and are typed `string`. `simulated` is the step's resolved `input` from
 * the last simulation, whose types win over an example's.
 */
export function inputHints(
  input: unknown,
  sources: readonly DataSource[],
  simulated?: unknown,
): InputHint[] {
  if (!isObject(input)) return [];
  const resolved = isObject(simulated) ? simulated : {};
  return Object.entries(input).map(([key, value]) => {
    const seen = Object.hasOwn(resolved, key) ? typeOf(resolved[key]) : null;
    const ref = typeof value === 'string' ? WHOLE_REF.exec(value)?.[1] : undefined;
    if (ref === undefined) {
      const text = typeof value === 'string';
      return { key, from: null, type: seen ?? (text ? 'string' : typeOf(value)), text };
    }
    const found = findField(sources, ref);
    if (found === null) return { key, from: ref, type: seen, text: false };
    const { source, field } = found;
    return {
      key,
      from: `${source.name} › ${field.label}`,
      type: seen,
      text: false,
      ...(field.sample === undefined ? {} : { sample: field.sample }),
    };
  });
}

const INDENT = '  ';

/**
 * Tab and Shift+Tab in the code box: indent or outdent every line the selection touches, or
 * insert two spaces at a bare caret. Returns the new text and selection.
 */
export function indentText(
  text: string,
  start: number,
  end: number,
  outdent: boolean,
): { text: string; start: number; end: number } {
  if (start === end && !outdent) {
    return {
      text: text.slice(0, start) + INDENT + text.slice(end),
      start: start + INDENT.length,
      end: start + INDENT.length,
    };
  }
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  // A selection that ends at a line's start doesn't take that line along.
  const selEnd = end > start && text[end - 1] === '\n' ? end - 1 : end;
  // Whole lines, so a caret inside the last line's indent still sees all of it.
  const found = text.indexOf('\n', selEnd);
  const lastEnd = found === -1 ? text.length : found;
  const lines = text.slice(lineStart, lastEnd).split('\n');
  const shifts = lines.map((line) => {
    if (!outdent) return INDENT.length;
    return line.startsWith(INDENT) ? -2 : line.startsWith(' ') ? -1 : 0;
  });
  const changed = lines.map((line, i) => {
    const shift = shifts[i] ?? 0;
    return shift >= 0 ? INDENT.slice(0, shift) + line : line.slice(-shift);
  });
  // Moves an offset with its line's change; an offset inside removed spaces lands at the text.
  const map = (at: number): number => {
    let old = lineStart;
    let moved = lineStart;
    for (let i = 0; i < lines.length; i += 1) {
      const len = lines[i]?.length ?? 0;
      const shift = shifts[i] ?? 0;
      if (at <= old + len) return moved + Math.max(0, at - old + shift);
      old += len + 1;
      moved += len + shift + 1;
    }
    return at + (moved - old);
  };
  return {
    text: text.slice(0, lineStart) + changed.join('\n') + text.slice(lastEnd),
    start: map(start),
    end: map(end),
  };
}

/** The 1-based line and column of a caret, for the editor's status line. */
export function caretPosition(text: string, at: number): { line: number; column: number } {
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  return { line, column: at - (before.lastIndexOf('\n') + 1) + 1 };
}
