// The smallest request an operation's schema accepts (REQ-760), so a leak probe gets past
// validation and reaches the lookup that must answer 404. Built from openapi.production.json,
// so a new route's probe needs no hand-written body. Schemas are read as plain JSON.

type Json = Readonly<Record<string, unknown>>;

const isRecord = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = (v: unknown): Json => (isRecord(v) ? v : {});
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function fitsLength(s: Json, v: string): boolean {
  return v.length >= (num(s['minLength']) ?? 0) && v.length <= (num(s['maxLength']) ?? Infinity);
}

const FORMATS: Readonly<Record<string, string>> = {
  'date-time': '2026-12-09T00:00:00.000Z',
  date: '2026-12-09',
  uri: 'https://example.com',
  url: 'https://example.com',
  email: 'probe@example.com',
  uuid: '00000000-0000-4000-8000-000000000000',
};

function sampleString(s: Json): string {
  const format = FORMATS[str(s['format']) ?? ''];
  if (format !== undefined) return format;
  const pattern = str(s['pattern']);
  // Ids carry their prefix in the pattern (`^usr_.*`); a literal head is enough to match those.
  const head = /^\^([A-Za-z0-9_-]*)/.exec(pattern ?? '')?.[1] ?? '';
  const named = `${head}probe`.padEnd(num(s['minLength']) ?? 1, 'x');
  if (pattern === undefined) return named.slice(0, num(s['maxLength']));
  const re = new RegExp(pattern);
  // Other patterns are versions, digests, commits and URLs; try one of each shape.
  // A fixed-length token (`{43}`) gets that many characters.
  const fixed = Number(/\{(\d+)\}\$?$/.exec(pattern)?.[1] ?? 0);
  const shapes = [
    named,
    '1',
    '"1"',
    '0'.repeat(40),
    '0'.repeat(64),
    'a'.repeat(fixed),
    FORMATS['uuid'] ?? '',
    'https://example.com/probe',
  ];
  return shapes.find((v) => re.test(v) && fitsLength(s, v)) ?? named;
}

/** A value `schema` accepts, or the closest the walk can get; the server's answer says if not. */
export function sampleValue(schema: unknown): unknown {
  const s = rec(schema);
  if ('const' in s) return s['const'];
  const choices = list(s['enum']);
  if (choices.length > 0) return choices[0];
  if ('default' in s) return s['default'];
  const branches = list(s['anyOf'] ?? s['oneOf']);
  if (branches.length > 0) {
    return sampleValue(branches.find((b) => rec(b)['type'] !== 'null') ?? branches[0]);
  }
  const parts = list(s['allOf']);
  if (parts.length > 0) {
    return parts.reduce<Record<string, unknown>>(
      (acc, p) => ({ ...acc, ...rec(sampleValue(p)) }),
      {},
    );
  }
  const type = Array.isArray(s['type'])
    ? list(s['type']).find((t) => t !== 'null')
    : (s['type'] ?? (isRecord(s['properties']) ? 'object' : undefined));
  if (type === 'object') {
    const props = rec(s['properties']);
    const out: Record<string, unknown> = {};
    for (const key of list(s['required'])) {
      if (typeof key === 'string') out[key] = sampleValue(props[key]);
    }
    return out;
  }
  if (type === 'array') {
    return Array.from({ length: num(s['minItems']) ?? 0 }, () => sampleValue(s['items']));
  }
  if (type === 'string') return sampleString(s);
  // 100 sits inside most ranges (attempts, waits, sizes); the bounds pull it in otherwise.
  if (type === 'integer' || type === 'number') {
    return Math.min(
      Math.max(100, num(s['minimum']) ?? -Infinity, (num(s['exclusiveMinimum']) ?? -Infinity) + 1),
      num(s['maximum']) ?? Infinity,
    );
  }
  // A `confirm: true` guard is the common reason a boolean is required at all.
  if (type === 'boolean') return true;
  return 'probe';
}

export interface SampledRequest {
  readonly headers: Record<string, string>;
  readonly query: Record<string, string>;
  /** JSON text, or undefined when the operation takes no JSON body. */
  readonly payload: string | undefined;
}

/** The required headers, query and JSON body `op` declares; path parameters are the caller's. */
export function sampleRequest(op: unknown): SampledRequest {
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  for (const raw of list(rec(op)['parameters'])) {
    const p = rec(raw);
    const name = str(p['name']);
    if (p['required'] !== true || name === undefined) continue;
    if (p['in'] !== 'header' && p['in'] !== 'query') continue;
    const v = sampleValue(p['schema'] ?? { type: 'string' });
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    if (p['in'] === 'header') headers[name.toLowerCase()] = text;
    else query[name] = text;
  }
  const content = rec(rec(rec(op)['requestBody'])['content']);
  const json = rec(content['application/json'])['schema'];
  return {
    headers,
    query,
    payload: json === undefined ? undefined : JSON.stringify(sampleValue(json)),
  };
}
