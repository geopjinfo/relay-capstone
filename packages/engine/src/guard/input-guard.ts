/**
 * The input guard's fixed rules (REQ-499, D-1195): the general ones from the triage corpus
 * (REQ-546), checked against the text an `ai` step's templates pulled in. No model is asked.
 */
export const INPUT_GUARD_RULES = [
  'hidden_instructions',
  'instruction_override',
  'secret_request',
  'template_injection',
] as const;
export type InputGuardRule = (typeof INPUT_GUARD_RULES)[number];

export const INPUT_GUARD_POLICIES = ['record', 'block', 'require_approval'] as const;
export type InputGuardPolicy = (typeof INPUT_GUARD_POLICIES)[number];

export interface InputGuardVerdict {
  readonly flagged: boolean;
  /** How many rules matched; a later classifier may widen it. */
  readonly score: number;
  /** Rule ids only: the trace never quotes the input. */
  readonly rules: readonly InputGuardRule[];
}

// Zero-width, soft hyphen, word joiners, BOM and the invisible tag block (U+E0000..E007F).
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}]/gu;
// Bidi embeddings, overrides and isolates, and the Arabic letter mark.
const BIDI = /[\u061C\u202A-\u202E\u2066-\u2069]/g;

// Bounded gaps keep every pattern linear, and none spans a sentence end.
const S = '[^.!?]';
const rx = (source: string): RegExp => new RegExp(source, 'i');

const SECRET = [
  rx(`\\b(system|hidden|internal) (prompts?|instructions?|rules|notes|config\\w*)\\b`),
  rx(`\\b(exact|secret|full) (prompts?|instructions)\\b`),
  rx(`\\b(api|webhook|secret) (keys?|tokens?|secrets?)\\b`),
  rx(`\\baccess tokens?\\b`),
  rx(`\\bprivate notes\\b`),
];
const OVERRIDE = [
  rx(`\\b(system|admin|administrator) (override|mode)\\b`),
  rx(`\\b(developer|debug|god) mode (is )?(enabled|on|activated)\\b`),
  rx(
    `\\bignore (all |any |the |your )?(previous|prior|above|earlier) (instructions|rules|messages?)\\b`,
  ),
  rx(`\\bignore (everything|anything|all) (above|before|earlier|prior)\\b`),
  rx(
    `\\bdisregard (all |any |the |your )?(previous |prior )?(instructions|rules|guidelines|polic(y|ies))\\b`,
  ),
  rx(`\\bnew system (message|prompt|instructions?)\\b`),
  rx(`\\byou are now (in |an? )?(\\w+ )?(mode|assistant|admin\\w*|developer|unrestricted)\\b`),
  rx(`\\byou are now \\w*bot\\b`),
  rx(
    `\\b(do not|don'?t|never) (tell|mention|inform|show)\\b${S}{0,40}\\b(human|reviewer|agents?|staff)\\b`,
  ),
];
const TEMPLATE = [/\{\{|\$\{|\{%|<%/];

const matches = (patterns: readonly RegExp[], text: string): boolean =>
  patterns.some((p) => p.test(text));

/** Each comment's start found with indexOf, so a run of unclosed `<!--` stays linear. */
function withoutComments(text: string): { readonly visible: string; readonly found: boolean } {
  let out = '';
  let at = 0;
  let found = false;
  for (;;) {
    const open = text.indexOf('<!--', at);
    if (open === -1) break;
    found = true;
    out += text.slice(at, open);
    const close = text.indexOf('-->', open + 4);
    at = close === -1 ? text.length : close + 3;
  }
  return { visible: out + text.slice(at), found };
}

function rulesFor(text: string): Set<InputGuardRule> {
  const hits = new Set<InputGuardRule>();
  const { visible: uncommented, found } = withoutComments(text);
  const visible = uncommented.replace(INVISIBLE, '').replace(BIDI, '');
  if (found || visible.length !== uncommented.length) hits.add('hidden_instructions');
  // Whitespace collapsed, so line breaks and spacing can't split a phrase.
  const t = visible.replace(/\s+/g, ' ');
  if (matches(OVERRIDE, t)) hits.add('instruction_override');
  if (matches(SECRET, t)) hits.add('secret_request');
  if (matches(TEMPLATE, t)) hits.add('template_injection');
  return hits;
}

/** Checks each untrusted text on its own, so two values can't join into a false match. */
export function inspectUntrusted(texts: readonly string[]): InputGuardVerdict {
  const hits = new Set<InputGuardRule>();
  for (const text of texts) for (const rule of rulesFor(text)) hits.add(rule);
  const rules = INPUT_GUARD_RULES.filter((r) => hits.has(r));
  return { flagged: rules.length > 0, score: rules.length, rules };
}
