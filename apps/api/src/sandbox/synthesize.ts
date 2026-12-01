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
export function synthesize(schema: unknown, depth = 0): unknown {
  if (!isRecord(schema) || depth > 32) return {};
  if (Array.isArray(schema['enum']) && schema['enum'].length > 0) return schema['enum'][0];
  if ('const' in schema) return schema['const'];
  for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0) return synthesize(options[0], depth + 1);
  }
  switch (firstType(schema) ?? (isRecord(schema['properties']) ? 'object' : '')) {
    case 'object': {
      const props = isRecord(schema['properties']) ? schema['properties'] : {};
      const required = Array.isArray(schema['required'])
        ? schema['required'].filter((k): k is string => typeof k === 'string')
        : [];
      return Object.fromEntries(required.map((k) => [k, synthesize(props[k], depth + 1)]));
    }
    case 'array': {
      const min = num(schema['minItems']) ?? 0;
      return Array.from({ length: Math.min(min, 100) }, () =>
        synthesize(schema['items'], depth + 1),
      );
    }
    case 'string': {
      const min = num(schema['minLength']) ?? 0;
      const max = num(schema['maxLength']) ?? Infinity;
      const text = 'example';
      return text.length >= min ? text.slice(0, max) : text.padEnd(min, 'x');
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
