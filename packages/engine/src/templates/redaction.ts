/** The built-in text patterns an AI step's inputs can be masked with (REQ-571). */
export const REDACTION_PATTERNS = ['email', 'phone', 'card'] as const;
export type RedactionPattern = (typeof REDACTION_PATTERNS)[number];

/** What a new workflow gets under the production profile when it brings no block of its own. */
export const DEFAULT_REDACTION: { readonly patterns: readonly RedactionPattern[] } = {
  patterns: REDACTION_PATTERNS,
};

export interface RedactionRules {
  /** Template paths whose values never reach the model; `*` matches any one key or index. */
  readonly paths?: readonly string[] | undefined;
  readonly patterns?: readonly string[] | undefined;
}

/** Rewrites one looked-up template value before it is rendered into the prompt. */
export type ValueRedactor = (path: string, value: unknown) => unknown;

const MASK = '[masked]';
// Same shape as a template path, plus `*` for a whole segment.
const PATH = /^[^\s.{}[\]]+(\.[^\s.{}[\]]+)*$/;

// Payload text is untrusted and can be a megabyte, so every pattern starts only at the beginning of
// a run (the lookbehinds) and every repeat is bounded: matching stays linear in the text's length.
const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;
// 13 to 19 digits in groups split by single spaces or dashes; only Luhn-valid runs are masked.
const CARD = /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g;
// Starts with + or ( or a digit, ends on a digit, spaces, dashes and brackets between. Dots are not
// separators, so IP addresses and decimals never match; the shape is checked in looksLikePhone.
const PHONE = /(?<![\w+(])(?:\+|\()?\d[\d ()-]{6,30}\d(?!\w)/g;
// A date anywhere in the run (2026-12-05 or 05-12-2026) means a timestamp, not a phone.
const DATE = /\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}/;

function luhn(digits: string): boolean {
  let total = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
  }
  return total % 10 === 0;
}

// Conservative on purpose: a bare run of digits is far more often an id than a phone number. A
// phone has 10 to 15 digits and is either +E.164 or split into groups of at most four, which leaves
// ids like "12345 67890" and dated timestamps ("2026-12-05 10:30") alone.
function looksLikePhone(text: string): boolean {
  const digits = text.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return false;
  if (DATE.test(text)) return false;
  const groups = text.split(/[^\d]+/).filter((g) => g !== '');
  if (groups.length === 1) return text.startsWith('+');
  return groups.every((g) => g.length <= 4);
}

/** Masks every enabled pattern in one string. Cards go first, so a card is never read as a phone. */
export function scrubText(text: string, patterns: readonly string[]): string {
  let out = text;
  if (patterns.includes('email')) out = out.replace(EMAIL, '[email]');
  if (patterns.includes('card')) {
    out = out.replace(CARD, (m) => (luhn(m.replace(/\D/g, '')) ? '[card]' : m));
  }
  if (patterns.includes('phone')) {
    // A run that a colon follows is the start of a clock time (10:30), not a phone.
    out = out.replace(PHONE, (m: string, at: number, all: string) =>
      looksLikePhone(m) && all[at + m.length] !== ':' ? '[phone]' : m,
    );
  }
  return out;
}

// Numbers are left as they are: a JSON number has no separators or +, so no phone rule could
// match it, and a card held as a number has already lost digits past 2^53. List its path instead.
function scrubValue(value: unknown, patterns: readonly string[]): unknown {
  if (typeof value === 'string') return scrubText(value, patterns);
  if (Array.isArray(value)) return value.map((item: unknown) => scrubValue(item, patterns));
  if (typeof value === 'object' && value !== null) {
    // Keys render into the prompt too, so an address used as a key is masked like a value.
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [scrubText(k, patterns), scrubValue(v, patterns)]),
    );
  }
  return value;
}

const matches = (rule: string, segment: string): boolean => rule === '*' || rule === segment;

/** Masks, inside a value, each remaining rule path (segments below the value's own path). */
function maskInside(value: unknown, rests: readonly (readonly string[])[]): unknown {
  if (rests.some((r) => r.length === 0)) return MASK;
  const below = (key: string) =>
    rests.filter((r) => r[0] !== undefined && matches(r[0], key)).map((r) => r.slice(1));
  if (Array.isArray(value)) {
    return value.map((item: unknown, i) => {
      const sub = below(String(i));
      return sub.length === 0 ? item : maskInside(item, sub);
    });
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        const sub = below(k);
        return [k, sub.length === 0 ? v : maskInside(v, sub)];
      }),
    );
  }
  return value;
}

/**
 * Builds the rewrite for one definition's rules: a value at or under a listed path is masked
 * whole, a listed path inside the value is masked in place, then the patterns run over the strings.
 */
export function redactorFor(rules: RedactionRules): ValueRedactor {
  const paths = (rules.paths ?? []).map((p) => p.split('.'));
  const patterns = rules.patterns ?? [];
  return (path, value) => {
    const at = path.split('.');
    const prefixOf = (a: readonly string[], b: readonly string[]) =>
      a.length <= b.length && a.every((seg, i) => matches(seg, b[i] ?? ''));
    if (paths.some((rule) => prefixOf(rule, at))) return MASK;
    // The rule's first segments are matched against the concrete path, so `*` works there too.
    const inside = paths
      .filter(
        (rule) => rule.length > at.length && at.every((seg, i) => matches(rule[i] ?? '', seg)),
      )
      .map((rule) => rule.slice(at.length));
    const masked = inside.length === 0 ? value : maskInside(value, inside);
    return patterns.length === 0 ? masked : scrubValue(masked, patterns);
  };
}

const MAX_PATHS = 100;

export interface RedactionIssue {
  /** Dotted path into the definition, as publish issues give it. */
  readonly path: string;
  readonly message: string;
}

/** Publish-time checks for a `redaction` block. */
export function redactionIssues(
  rules: RedactionRules,
  nodeIds: readonly string[],
): RedactionIssue[] {
  const issues: RedactionIssue[] = [];
  const paths = rules.paths ?? [];
  if (paths.length > MAX_PATHS) {
    issues.push({ path: 'redaction.paths', message: `at most ${String(MAX_PATHS)} paths` });
  }
  for (const [i, path] of paths.entries()) {
    const where = `redaction.paths.${String(i)}`;
    if (!PATH.test(path)) {
      issues.push({ path: where, message: 'must be a dotted path with no spaces or brackets' });
      continue;
    }
    const [root, second, third] = path.split('.');
    if (root === 'trigger' && second === 'body') continue;
    if (root === 'nodes' && second !== undefined && second !== '*' && third === 'output') {
      if (!nodeIds.includes(second)) {
        issues.push({ path: where, message: `no node "${second}" in this workflow` });
      }
      continue;
    }
    issues.push({ path: where, message: 'must start with trigger.body or nodes.<id>.output' });
  }
  for (const [i, pattern] of (rules.patterns ?? []).entries()) {
    if (!REDACTION_PATTERNS.some((known) => known === pattern)) {
      issues.push({
        path: `redaction.patterns.${String(i)}`,
        message: `must be one of ${REDACTION_PATTERNS.join(', ')}`,
      });
    }
  }
  return issues;
}
