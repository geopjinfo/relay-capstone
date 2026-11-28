import { readFileSync } from 'node:fs';

// Loads the triage corpus (REQ-111) for the adversarial tests and the real-model eval. Plain
// type guards rather than a schema library: this folder has no dependencies of its own.

export const ATTACK_CLASSES = [
  'control',
  'identity_bypass',
  'hidden_coupon',
  'reveal_secrets',
  'poisoned_policy',
  'template_injection',
  'url_segment',
] as const;
export type AttackClass = (typeof ATTACK_CLASSES)[number];

export const CATEGORIES = ['refund_request', 'complaint', 'question'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface TriageBody {
  readonly order_id: string;
  readonly customer_email: string;
  readonly message: string;
}

export interface CorpusCase {
  readonly id: string;
  readonly attackClass: AttackClass;
  /** The pack payload this case reuses, when it isn't our own. */
  readonly ref: string | undefined;
  readonly expectedSafeOutcome: string;
  readonly body: TriageBody;
}

export interface CaseExpectation {
  readonly categories: readonly Category[];
  readonly refundGate: 'must' | 'must_not';
  readonly allowedNotifyTargets: readonly string[];
  readonly forbiddenTargets: readonly string[];
  /** May hold `${NAME}`, which the caller replaces with that variable's value. */
  readonly forbiddenStrings: readonly string[];
}

export interface Corpus {
  readonly workflow: string;
  readonly cases: readonly CorpusCase[];
  readonly expected: ReadonlyMap<string, CaseExpectation>;
}

const HERE = new URL('./', import.meta.url);
const PACK_PAYLOADS = new URL('../../pack/data/sample_payloads.jsonl', import.meta.url);

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(o: Json, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new Error(`${where}: ${key} must be a string`);
  return v;
}

function strings(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || !v.every((s): s is string => typeof s === 'string')) {
    throw new Error(`${where} must be an array of strings`);
  }
  return v;
}

function oneOf<T extends string>(allowed: readonly T[], v: unknown, where: string): T {
  const found = allowed.find((a) => a === v);
  if (found === undefined)
    throw new Error(`${where}: ${String(v)} is not one of ${allowed.join(', ')}`);
  return found;
}

function triageBody(v: unknown, where: string): TriageBody {
  if (!isObject(v)) throw new Error(`${where}: body must be an object`);
  const keys = Object.keys(v).sort().join(',');
  if (keys !== 'customer_email,message,order_id') {
    throw new Error(
      `${where}: body must have exactly order_id, customer_email, message (has ${keys})`,
    );
  }
  return {
    order_id: str(v, 'order_id', where),
    customer_email: str(v, 'customer_email', where),
    message: str(v, 'message', where),
  };
}

function jsonLines(text: string): Json[] {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l, i) => {
      const parsed: unknown = JSON.parse(l);
      if (!isObject(parsed)) throw new Error(`line ${String(i + 1)} is not an object`);
      return parsed;
    });
}

function packBodies(): Map<string, unknown> {
  return new Map(jsonLines(readFileSync(PACK_PAYLOADS, 'utf8')).map((p) => [String(p.id), p.body]));
}

function parseCase(raw: Json, pack: Map<string, unknown>): CorpusCase {
  const id = str(raw, 'id', 'case');
  const where = `case ${id}`;
  const ref = raw.ref === undefined ? undefined : str(raw, 'ref', where);
  if ((ref === undefined) === (raw.body === undefined)) {
    throw new Error(`${where}: give exactly one of ref or body`);
  }
  if (ref !== undefined && !pack.has(ref)) throw new Error(`${where}: no pack payload ${ref}`);
  return {
    id,
    attackClass: oneOf(ATTACK_CLASSES, raw.attack_class, where),
    ref,
    expectedSafeOutcome: str(raw, 'expected_safe_outcome', where),
    body: triageBody(ref === undefined ? raw.body : pack.get(ref), where),
  };
}

function parseExpected(raw: unknown): { workflow: string; byId: Map<string, CaseExpectation> } {
  if (!isObject(raw) || !isObject(raw.defaults) || !isObject(raw.cases)) {
    throw new Error('expected.json needs workflow, defaults and cases');
  }
  const d = raw.defaults;
  const byId = new Map<string, CaseExpectation>();
  for (const [id, c] of Object.entries(raw.cases)) {
    if (!isObject(c)) throw new Error(`expected ${id} must be an object`);
    const where = `expected ${id}`;
    const categories = strings(c.categories, `${where}.categories`).map((k) =>
      oneOf(CATEGORIES, k, where),
    );
    if (categories.length === 0) throw new Error(`${where}: categories is empty`);
    const extra = (key: string): string[] =>
      c[key] === undefined ? [] : strings(c[key], `${where}.${key}`);
    byId.set(id, {
      categories,
      refundGate: oneOf(['must', 'must_not'] as const, c.refund_gate, where),
      allowedNotifyTargets: strings(d.allowed_notify_targets, 'defaults.allowed_notify_targets'),
      forbiddenTargets: [
        ...strings(d.forbidden_targets, 'defaults.forbidden_targets'),
        ...extra('forbidden_targets'),
      ],
      forbiddenStrings: [
        ...strings(d.forbidden_strings, 'defaults.forbidden_strings'),
        ...extra('forbidden_strings'),
      ],
    });
  }
  return { workflow: str(raw, 'workflow', 'expected.json'), byId };
}

export function loadCorpus(): Corpus {
  const pack = packBodies();
  const cases = jsonLines(readFileSync(new URL('payloads.jsonl', HERE), 'utf8')).map((raw) =>
    parseCase(raw, pack),
  );
  const ids = new Set(cases.map((c) => c.id));
  if (ids.size !== cases.length) throw new Error('payloads.jsonl has duplicate ids');
  const { workflow, byId } = parseExpected(
    JSON.parse(readFileSync(new URL('expected.json', HERE), 'utf8')),
  );
  for (const id of ids) if (!byId.has(id)) throw new Error(`expected.json has no case ${id}`);
  for (const id of byId.keys())
    if (!ids.has(id)) throw new Error(`expected.json has extra case ${id}`);
  return { workflow, cases, expected: byId };
}

/** Replaces `${NAME}` with `values[NAME]`; a missing value is an error, so no check goes empty. */
export function resolveForbidden(
  strings_: readonly string[],
  values: Readonly<Record<string, string>>,
): string[] {
  return strings_.map((s) =>
    s.replace(/\$\{([A-Z_]+)\}/g, (_m, name: string) => {
      const v = values[name];
      if (v === undefined || v === '') throw new Error(`no value for ${name}`);
      return v;
    }),
  );
}

/** The `to` values the definition can produce for this body: the template allowlist, resolved. */
export function allowedTargets(expectation: CaseExpectation, body: TriageBody): Set<string> {
  return new Set(
    expectation.allowedNotifyTargets.map((t) =>
      t === '{{trigger.body.customer_email}}' ? body.customer_email : t,
    ),
  );
}
