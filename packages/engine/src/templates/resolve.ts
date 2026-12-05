import type { NodeSpec } from '../catalog/catalog.js';
import type { ValueRedactor } from './redaction.js';

export interface TemplateScope {
  readonly trigger: { readonly body: unknown };
  /** The latest output of each node that has run; in a loop that's the most recent execution. */
  readonly nodes: Readonly<Record<string, { readonly output: unknown }>>;
}

export interface TemplateError {
  readonly code: 'template_unresolved';
  readonly message: string;
  /** The param that held the template; '' when a bare string was rendered. */
  readonly param: string;
}

export type ResolveResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: TemplateError };

const TEMPLATE = /\{\{(.*?)\}\}/gs;
// A path is dot-separated segments with no spaces or braces. Anything else is an expression, which D-008 rules out.
const PATH = /^[^\s.{}[\]]+(\.[^\s.{}[\]]+)*$/;

type Lookup = { found: true; value: unknown } | { found: false; at: string };

// Only these roots are data (D-008): anything else in the scope, now or later, is never reachable.
function isAllowedRoot(segments: readonly string[]): boolean {
  const [root, second, third] = segments;
  if (root === 'trigger') return second === 'body';
  return root === 'nodes' && second !== undefined && third === 'output';
}

function lookup(scope: TemplateScope, path: string): Lookup {
  const segments = path.split('.');
  if (!isAllowedRoot(segments)) return { found: false, at: segments.slice(0, 3).join('.') };
  let current: unknown = scope;
  for (const [i, segment] of segments.entries()) {
    // Own data properties only: `constructor`, `__proto__` and `toString` never reach the prototype chain (REQ-062).
    const own =
      typeof current === 'object' && current !== null
        ? Object.getOwnPropertyDescriptor(current, segment)
        : undefined;
    if (own === undefined || !('value' in own)) {
      return { found: false, at: segments.slice(0, i + 1).join('.') };
    }
    current = own.value;
  }
  return { found: true, value: current };
}

export type TemplateReference =
  | { readonly kind: 'trigger'; readonly raw: string; readonly path: string }
  | {
      readonly kind: 'node';
      readonly raw: string;
      readonly path: string;
      readonly nodeId: string;
      /** The segments after `output`: `["category"]` for `nodes.classify.output.category`. */
      readonly field: readonly string[];
    }
  | { readonly kind: 'not_a_path' | 'bad_root'; readonly raw: string };

/** Every `{{...}}` in a string, read the way renderTemplate reads it, for publish-time checks. */
export function templateReferences(template: string): TemplateReference[] {
  return [...template.matchAll(TEMPLATE)].map((match): TemplateReference => {
    const raw = match[0];
    const path = (match[1] ?? '').trim();
    if (!PATH.test(path)) return { kind: 'not_a_path', raw };
    const segments = path.split('.');
    if (!isAllowedRoot(segments)) return { kind: 'bad_root', raw };
    const [root, nodeId] = segments;
    return root === 'nodes' && nodeId !== undefined
      ? { kind: 'node', raw, path, nodeId, field: segments.slice(3) }
      : { kind: 'trigger', raw, path };
  });
}

function toText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // Objects, arrays and null go in as JSON (D-055). undefined, functions and symbols have no JSON
  // form, so the caller treats them as unresolved instead of rendering "undefined".
  const json: unknown = JSON.stringify(value);
  return typeof json === 'string' ? json : undefined;
}

/**
 * Every string in a looked-up value, keys included, each on its own. Its JSON text would turn a
 * newline inside a string into `\n`, which a rule's whitespace match never sees (REQ-499).
 */
function textsIn(value: unknown, out: string[]): void {
  // A stack, not recursion: a deeply nested body must not overflow the planner.
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next: unknown = pending.pop();
    if (typeof next === 'string') out.push(next);
    else if (typeof next === 'object' && next !== null) {
      // Object.entries gives an array's items too; only an object's keys are text.
      const keyed = !Array.isArray(next);
      for (const [key, item] of Object.entries(next)) {
        if (keyed) out.push(key);
        pending.push(item);
      }
    }
  }
}

/**
 * The strings each `{{path}}` in a string looks up: what came from the trigger or an earlier
 * step, never the author's own text (REQ-499). Numbers, booleans and null carry no words. A
 * template that doesn't resolve adds nothing; the step then fails on it anyway.
 */
export function templatedTexts(template: string, scope: TemplateScope): string[] {
  const texts: string[] = [];
  for (const match of template.matchAll(TEMPLATE)) {
    const path = (match[1] ?? '').trim();
    if (!PATH.test(path)) continue;
    const hit = lookup(scope, path);
    if (hit.found) textsIn(hit.value, texts);
  }
  return texts;
}

function fail(message: string, param: string): { ok: false; error: TemplateError } {
  return { ok: false, error: { code: 'template_unresolved', message, param } };
}

/**
 * Rewrites a substituted value before it's inserted, given the text rendered so far (URL encoding,
 * D-059). Returns undefined when the value can't be encoded, which fails the template.
 */
export type ValueEncoder = (text: string, renderedBefore: string) => string | undefined;

/**
 * Replaces every `{{path}}` in one pass. A resolved value is never scanned again, so a payload
 * that contains `{{...}}` stays literal text (REQ-018).
 */
export function renderTemplate(
  template: string,
  scope: TemplateScope,
  param = '',
  encode?: ValueEncoder,
  /** Masks a looked-up value before it renders, so the rendered text never holds it (REQ-571). */
  redact?: ValueRedactor,
): ResolveResult<string> {
  let out = '';
  let last = 0;
  for (const match of template.matchAll(TEMPLATE)) {
    const raw = match[0];
    const path = (match[1] ?? '').trim();
    if (!PATH.test(path)) return fail(`template ${raw} is not a path lookup`, param);
    const hit = lookup(scope, path);
    if (!hit.found)
      return fail(`template {{${path}}} did not resolve: no value at ${hit.at}`, param);
    const text = toText(redact === undefined ? hit.value : redact(path, hit.value));
    if (text === undefined)
      return fail(`template {{${path}}} did not resolve: the value has no JSON form`, param);
    out += template.slice(last, match.index);
    const encoded = encode === undefined ? text : encode(text, out);
    if (encoded === undefined)
      return fail(
        `template {{${path}}} did not resolve: the value can't be URL-encoded (a lone surrogate, or a whole . or .. segment)`,
        param,
      );
    out += encoded;
    last = match.index + raw.length;
  }
  return { ok: true, value: out + template.slice(last) };
}

// A string that is one template and nothing else, for params that keep a value's JSON type.
const WHOLE_TEMPLATE = /^\{\{([^{}]*)\}\}$/s;

/**
 * A whole-string `{{path}}` gives the looked-up value itself, so a code step's input keeps its
 * numbers, arrays and objects instead of their JSON text (D-955). Still a path lookup only.
 */
function resolveWhole(
  template: string,
  scope: TemplateScope,
  param: string,
): ResolveResult<unknown> | null {
  const match = WHOLE_TEMPLATE.exec(template);
  if (match === null) return null;
  const path = (match[1] ?? '').trim();
  if (!PATH.test(path)) return fail(`template {{${path}}} is not a path lookup`, param);
  const hit = lookup(scope, path);
  if (!hit.found) return fail(`template {{${path}}} did not resolve: no value at ${hit.at}`, param);
  if (toText(hit.value) === undefined) {
    return fail(`template {{${path}}} did not resolve: the value has no JSON form`, param);
  }
  return { ok: true, value: hit.value };
}

function resolveDeep(
  value: unknown,
  scope: TemplateScope,
  param: string,
  typed = false,
  redact?: ValueRedactor,
): ResolveResult<unknown> {
  if (typeof value === 'string') {
    return (
      (typed ? resolveWhole(value, scope, param) : null) ??
      renderTemplate(value, scope, param, undefined, redact)
    );
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      const r = resolveDeep(item, scope, param, typed, redact);
      if (!r.ok) return r;
      items.push(r.value);
    }
    return { ok: true, value: items };
  }
  if (typeof value === 'object' && value !== null) {
    const entries: [string, unknown][] = [];
    for (const [key, item] of Object.entries(value)) {
      const r = resolveDeep(item, scope, param, typed, redact);
      if (!r.ok) return r;
      entries.push([key, r.value]);
    }
    // fromEntries defines own properties, so a `__proto__` key stays data instead of setting the prototype.
    return { ok: true, value: Object.fromEntries(entries) };
  }
  return { ok: true, value };
}

/**
 * Resolves a node's params against the scope. Only params the catalog marks templatable are
 * scanned; strings inside object params resolve at any depth and keys never do. The first
 * unresolvable template fails the whole step.
 */
export function resolveParams(
  params: Readonly<Record<string, unknown>>,
  spec: Pick<NodeSpec<string>, 'templatableParams'>,
  scope: TemplateScope,
  encoders: Readonly<Partial<Record<string, ValueEncoder>>> = {},
  /** Params whose whole-string templates keep the looked-up value's type (D-955). */
  typedParams: readonly string[] = [],
  /** Per param, the masking its looked-up values go through (REQ-571). */
  redactors: Readonly<Partial<Record<string, ValueRedactor>>> = {},
): ResolveResult<Record<string, unknown>> {
  const templatable = new Set(spec.templatableParams);
  const entries: [string, unknown][] = [];
  for (const [name, value] of Object.entries(params)) {
    if (!templatable.has(name)) {
      entries.push([name, value]);
      continue;
    }
    const encode = Object.hasOwn(encoders, name) ? encoders[name] : undefined;
    const redact = Object.hasOwn(redactors, name) ? redactors[name] : undefined;
    const r =
      encode !== undefined && typeof value === 'string'
        ? renderTemplate(value, scope, name, encode, redact)
        : resolveDeep(value, scope, name, typedParams.includes(name), redact);
    if (!r.ok) return r;
    entries.push([name, r.value]);
  }
  return { ok: true, value: Object.fromEntries(entries) };
}
