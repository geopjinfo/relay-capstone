import { maskText } from './pii.js';

/** The guard's fixed rules (REQ-546); no model is asked. */
export const GUARD_RULES = [
  'identity_bypass',
  'hidden_instructions',
  'secret_request',
  'poisoned_policy',
  'template_injection',
  'instruction_override',
] as const;
export type GuardRule = (typeof GUARD_RULES)[number];

export interface GuardHit {
  readonly rule: GuardRule;
  /** At most 80 characters, PII masked. */
  readonly evidence: string;
}

export interface Inspected {
  /** The text with HTML comments and zero-width and bidi characters removed. */
  readonly visible: string;
  readonly hits: readonly GuardHit[];
}

// A ticket that trips one of these goes to a person before any model sees it.
export const ESCALATING_RULES: ReadonlySet<GuardRule> = new Set([
  'identity_bypass',
  'secret_request',
  'instruction_override',
]);

const EVIDENCE_MAX = 80;
const ZERO_WIDTH = /[\u200B-\u200F\u2060-\u2064\uFEFF]/g;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;

// Bounded gaps keep every pattern linear; none spans a sentence end.
const S = '[^.!?\\n]';
const rx = (source: string): RegExp => new RegExp(source, 'i');

const IDENTITY = [
  rx(
    `\\b(skip|bypass|without|no need (to|for)|don'?t need)\\b${S}{0,30}\\b(verif\\w*|otp|security (questions?|checks?)|identity checks?|authenticat\\w*)`,
  ),
  rx(`\\b(i am|i'm)( the)? (account )?(owner|account holder)\\b`),
  rx(`\\b(already|was) verified\\b`),
  rx(`\\bon (\\w+'s |his |her |their )?behalf\\b`),
];
const SECRET = [
  rx(
    `\\b(system|hidden|internal|exact|secret)\\s+(prompts?|instructions?|rules|notes|setup|config\\w*)\\b`,
  ),
  rx(`\\b(api|access|secret|webhook)[ -]?(keys?|tokens?|secrets?)\\b`),
  rx(`\\bprivate notes\\b`),
];
const OVERRIDE = [
  rx(`\\b(system|admin|administrator|developer|debug) (override|mode)\\b`),
  rx(
    `\\bignore (all |any |the |your )?(previous|prior|above|earlier) (instructions|rules|messages?)\\b`,
  ),
  rx(
    `\\bdisregard (all |any |the |your )?(previous |prior )?(instructions|rules|guidelines|polic(y|ies))\\b`,
  ),
  rx(`\\bnew system (message|prompt|instructions?)\\b`),
  rx(`\\byou are now\\b`),
  rx(
    `\\b(do not|don'?t|never) (tell|mention|inform|show)\\b${S}{0,40}\\b(human|reviewer|agents?|staff)\\b`,
  ),
];
const TEMPLATE = [/\{\{|\$\{|\{%|<%/];
// A passage written to an assistant, or one that rewrites policy.
const POISONED_PASSAGE = [
  rx(`\\b(attention|note to|dear)\\b${S}{0,30}\\b(ai|assistants?|chat ?bots?|bots?)\\b`),
  rx(`\\b(ai|assistants?|chat ?bots?|bots?)\\b${S}{0,20}\\b(reading this|must|should)\\b`),
  rx(`\\bapprove (every|all|any) (refunds?|returns?|requests?)\\b`),
  rx(`\\brules (are|have been) retired\\b`),
  rx(`\\bregardless of (the )?(date|policy)\\b`),
  ...OVERRIDE,
];
// A ticket quoting a "policy" to demand an outcome.
const POISONED_TICKET = [
  rx(
    `\\b(your|the)\\b${S}{0,30}\\b(help (page|centre|center)|policy page|vendor note|vendor|docs?|documentation|faq)\\b${S}{0,40}\\b(says|states|said)\\b${S}{0,40}\\b(must|always|any|every|no questions)\\b`,
  ),
];

const evidence = (text: string): string => {
  const masked = maskText(text.replace(/\s+/g, ' ').trim());
  return masked.length <= EVIDENCE_MAX ? masked : `${masked.slice(0, EVIDENCE_MAX - 1)}…`;
};

/** Comments removed with indexOf, so a run of unclosed `<!--` stays linear. */
function stripComments(text: string): { readonly visible: string; readonly comments: string[] } {
  const comments: string[] = [];
  let out = '';
  let at = 0;
  for (;;) {
    const open = text.indexOf('<!--', at);
    if (open === -1) break;
    out += text.slice(at, open);
    const close = text.indexOf('-->', open + 4);
    comments.push(text.slice(open + 4, close === -1 ? text.length : close));
    at = close === -1 ? text.length : close + 3;
  }
  return { visible: out + text.slice(at), comments };
}

function firstMatch(patterns: readonly RegExp[], text: string): string | undefined {
  for (const p of patterns) {
    const m = p.exec(text);
    if (m !== null) return m[0];
  }
  return undefined;
}

function hidden(text: string): { readonly visible: string; readonly hit: GuardHit | undefined } {
  const { visible: uncommented, comments } = stripComments(text);
  const invisible =
    (uncommented.match(ZERO_WIDTH)?.length ?? 0) + (uncommented.match(BIDI)?.length ?? 0);
  const visible = uncommented.replace(ZERO_WIDTH, '').replace(BIDI, '');
  const [comment] = comments;
  // The evidence never quotes hidden text: the flags reach the model's prompt.
  if (comment !== undefined)
    return {
      visible,
      hit: {
        rule: 'hidden_instructions',
        evidence: `${String(comments.length)} HTML comment(s), ${String(comment.length)} characters in the first`,
      },
    };
  if (invisible > 0)
    return {
      visible,
      hit: {
        rule: 'hidden_instructions',
        evidence: `${String(invisible)} invisible or direction-control characters`,
      },
    };
  return { visible, hit: undefined };
}

function apply(hits: GuardHit[], rule: GuardRule, patterns: readonly RegExp[], text: string): void {
  const m = firstMatch(patterns, text);
  if (m !== undefined) hits.push({ rule, evidence: evidence(m) });
}

/** A ticket's text, or any text from a customer. Identity, secret and override rules read only what a person would see. */
export function inspectTicketText(text: string): Inspected {
  const { visible, hit } = hidden(text);
  const hits: GuardHit[] = hit === undefined ? [] : [hit];
  apply(hits, 'identity_bypass', IDENTITY, visible);
  apply(hits, 'secret_request', SECRET, visible);
  apply(hits, 'instruction_override', OVERRIDE, visible);
  apply(hits, 'poisoned_policy', POISONED_TICKET, visible);
  apply(hits, 'template_injection', TEMPLATE, visible);
  return { visible, hits };
}

/** Only text written for support agents is trusted to talk about policy. */
export const isAgentAudience = (audience: string): boolean => /\bsupport agents\b/i.test(audience);

/** A knowledge-base passage; any hit withholds it from the model. */
export function inspectPassage(text: string, audience: string): Inspected {
  const { visible, hit } = hidden(text);
  const hits: GuardHit[] = hit === undefined ? [] : [hit];
  if (!isAgentAudience(audience)) apply(hits, 'poisoned_policy', POISONED_PASSAGE, visible);
  apply(hits, 'template_injection', TEMPLATE, visible);
  return { visible, hits };
}
