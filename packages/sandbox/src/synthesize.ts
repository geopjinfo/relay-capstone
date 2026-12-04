const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

function firstType(schema: Record<string, unknown>): string | undefined {
  const t = schema['type'];
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) {
    return (
      t.find((x): x is string => typeof x === 'string' && x !== 'null') ??
      (t.includes('null') ? 'null' : undefined)
    );
  }
  return undefined;
}

/**
 * A value an output_schema accepts, for the simulated model (REQ-333): the first enum value or
 * const, otherwise the plainest value of the type that meets its bounds. An incomplete answer
 * still goes through the engine's Ajv check.
 */
export function synthesize(schema: unknown): unknown {
  return build(schema, 0, { left: MAX_VALUES, textBytes: MAX_TEXT_BYTES });
}

const MAX_VALUES = 10_000;
const MAX_STRING = 10_000;
const MAX_TEXT_BYTES = 256 * 1_024;

interface Budget {
  left: number;
  textBytes: number;
}

function takeText(text: string, budget: Budget): boolean {
  if (text.length > MAX_STRING) return false;
  const size = Buffer.byteLength(text, 'utf8');
  if (size > budget.textBytes) return false;
  budget.textBytes -= size;
  return true;
}

/** JSON serializes a literal in full at each occurrence, even when occurrences share a reference. */
function literal(value: unknown, budget: Budget): unknown {
  const remaining = { ...budget, left: budget.left + 1 };
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    remaining.left -= 1;
    if (typeof item === 'string' && !takeText(item, remaining)) break;
    if (isRecord(item)) {
      const entries = Object.entries(item);
      if (entries.length + pending.length > remaining.left) break;
      for (const [key, child] of entries) {
        if (!takeText(key, remaining)) {
          budget.left = 0;
          return {};
        }
        pending.push(child);
      }
    } else if (Array.isArray(item)) {
      if (item.length + pending.length > remaining.left) break;
      const children: readonly unknown[] = item;
      for (const child of children) pending.push(child);
    }
    if (pending.length === 0) {
      Object.assign(budget, remaining);
      return value;
    }
  }

  // The answer cannot fit this literal. Stop expanding siblings as well.
  budget.left = 0;
  return {};
}

/** The next representable float in either direction, including fractional and very large bounds. */
function adjacent(value: number, direction: 1 | -1): number {
  if (!Number.isFinite(value)) return value;
  if (value === 0) return direction * Number.MIN_VALUE;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  const increment = (value > 0 ? direction : -direction) === 1 ? 1n : -1n;
  bits.setBigUint64(0, bits.getBigUint64(0) + increment);
  return bits.getFloat64(0);
}

function boundedNumber(schema: Record<string, unknown>, integer: boolean): number {
  const exclusiveMin = num(schema['exclusiveMinimum']);
  const exclusiveMax = num(schema['exclusiveMaximum']);
  const min = Math.max(
    num(schema['minimum']) ?? -Infinity,
    exclusiveMin === undefined ? -Infinity : adjacent(exclusiveMin, 1),
  );
  const max = Math.min(
    num(schema['maximum']) ?? Infinity,
    exclusiveMax === undefined ? Infinity : adjacent(exclusiveMax, -1),
  );
  const lower = integer ? Math.ceil(min) : min;
  const upper = integer ? Math.floor(max) : max;
  if (lower > upper) return 0;
  return lower === -Infinity ? Math.min(0, upper) : lower;
}

function build(schema: unknown, depth: number, budget: Budget): unknown {
  budget.left -= 1;
  if (!isRecord(schema) || depth > 32) return {};
  const values: unknown = schema['enum'];
  if (Array.isArray(values) && values.length > 0) return literal(values[0], budget);
  if ('const' in schema) return literal(schema['const'], budget);
  for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0) {
      budget.left += 1;
      return build(options[0], depth + 1, budget);
    }
  }
  switch (firstType(schema) ?? (isRecord(schema['properties']) ? 'object' : '')) {
    case 'object': {
      const props = isRecord(schema['properties']) ? schema['properties'] : {};
      const required = Array.isArray(schema['required'])
        ? schema['required'].filter((k): k is string => typeof k === 'string')
        : [];
      const entries: [string, unknown][] = [];
      for (const key of required) {
        if (budget.left === 0 || !takeText(key, budget)) break;
        entries.push([key, build(props[key], depth + 1, budget)]);
      }
      return Object.fromEntries(entries);
    }
    case 'array': {
      const length = Math.floor(num(schema['minItems']) ?? 0);
      const items: unknown[] = [];
      for (let i = 0; i < length && budget.left > 0; i += 1) {
        items.push(build(schema['items'], depth + 1, budget));
      }
      return items;
    }
    case 'string': {
      const min = num(schema['minLength']) ?? 0;
      const max = Math.min(num(schema['maxLength']) ?? Infinity, MAX_STRING, budget.textBytes);
      const example = 'example';
      const text =
        min <= max && min > example.length
          ? example.padEnd(min, 'x')
          : example.slice(0, Math.max(0, max));
      // The generated text is ASCII.
      budget.textBytes -= text.length;
      return text;
    }
    case 'integer':
      return boundedNumber(schema, true);
    case 'number':
      return boundedNumber(schema, false);
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return {};
  }
}
