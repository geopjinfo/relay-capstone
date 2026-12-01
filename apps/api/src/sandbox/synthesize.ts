const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

function firstType(schema: Record<string, unknown>): string | undefined {
  const t = schema['type'];
  if (typeof t === 'string') return t;
  if (Array.isArray(t)) return t.find((x): x is string => typeof x === 'string' && x !== 'null');
  return undefined;
}

/**
 * A value an output_schema accepts, for the simulated model (REQ-333): the first `enum` value or
 * the `const`, otherwise the plainest value of the type that meets its bounds. Every required
 * property is filled, and only those, so `additionalProperties: false` never bites. A schema this
 * can't satisfy still gets an answer; the engine's Ajv check then fails it, as a real model would.
 */
export function synthesize(schema: unknown): unknown {
  return build(schema, 0, { left: MAX_VALUES, chars: MAX_CHARS });
}

/**
 * Caps on the answer's size: nested `minItems` multiply, and an output_schema comes from the
 * caller, so without them one request could build a value large enough to stall the process.
 * A schema that needs more than this gets a smaller answer, which the AI step's Ajv check fails.
 */
const MAX_VALUES = 10_000;
const MAX_STRING = 10_000;
/** Characters across every string in the answer, so 10,000 long strings can't add up. */
const MAX_CHARS = 256 * 1_024;

function build(schema: unknown, depth: number, budget: { left: number; chars: number }): unknown {
  budget.left -= 1;
  if (!isRecord(schema) || depth > 32 || budget.left < 0) return {};
  if (Array.isArray(schema['enum']) && schema['enum'].length > 0) return schema['enum'][0];
  if ('const' in schema) return schema['const'];
  for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0) return build(options[0], depth + 1, budget);
  }
  switch (firstType(schema) ?? (isRecord(schema['properties']) ? 'object' : '')) {
    case 'object': {
      const props = isRecord(schema['properties']) ? schema['properties'] : {};
      const required = Array.isArray(schema['required'])
        ? schema['required'].filter((k): k is string => typeof k === 'string')
        : [];
      return Object.fromEntries(required.map((k) => [k, build(props[k], depth + 1, budget)]));
    }
    case 'array': {
      const min = num(schema['minItems']) ?? 0;
      return Array.from({ length: Math.max(0, Math.min(min, 100, budget.left)) }, () =>
        build(schema['items'], depth + 1, budget),
      );
    }
    case 'string': {
      const min = num(schema['minLength']) ?? 0;
      const max = num(schema['maxLength']) ?? Infinity;
      const text = 'example';
      const out =
        text.length >= min
          ? text.slice(0, max)
          : min > MAX_STRING || min > budget.chars
            ? text
            : text.padEnd(min, 'x');
      budget.chars -= out.length;
      return out;
    }
    case 'integer':
    case 'number': {
      const min = num(schema['minimum']) ?? num(schema['exclusiveMinimum']);
      if (min === undefined) return 0;
      const n =
        schema['exclusiveMinimum'] !== undefined && num(schema['minimum']) === undefined
          ? min + 1
          : min;
      return firstType(schema) === 'integer' ? Math.ceil(n) : n;
    }
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return {};
  }
}
