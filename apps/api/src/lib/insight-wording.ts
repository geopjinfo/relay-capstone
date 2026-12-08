import type { AiInsights } from '@relay/contract';
import { dollars } from './ai-insights.js';

// A weekly digest's summary worded by a model (REQ-599 part three, D-1744). The model gets only
// facts that code already computed, written out as the strings it may repeat, and its text is
// kept only when every number in it is one of those strings. Anything else falls back to the
// template, so a model can change the wording and never a figure.

/** Long enough for a short paragraph; a longer answer is refused, not cut. */
export const MAX_WORDED_CHARS = 1_200;
export const WORDING_MAX_TOKENS = 400;

export interface ChatMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

const money = (micros: string): string => dollars(BigInt(micros));
const pct = (n: number): string => `${String(Math.abs(n))}%`;

/** The facts as the model sees them: every figure already formatted, nothing to compute. */
export function wordingFacts(i: AiInsights): Record<string, unknown> {
  return {
    week: { from: i.from, to: i.to },
    spend: money(i.week_micros),
    spend_week_before: money(i.prior_week_micros),
    change:
      i.change_pct === null
        ? 'nothing was spent the week before'
        : `${i.change_pct >= 0 ? 'up' : 'down'} ${pct(i.change_pct)}`,
    dearest_workflows: i.workflows.map((w) => ({
      workflow: w.workflow_id,
      spend: money(w.week_micros),
      spend_week_before: money(w.prior_week_micros),
      calls: w.calls,
      repair_spend: money(w.repair_micros),
      top_model: w.top_model,
    })),
    open_spend_flags: i.open_anomalies,
    suggestions: i.suggestions.map((s) => {
      switch (s.kind) {
        case 'cap_repair_calls':
          return { kind: 'repair calls', workflow: s.workflow_id, cost: money(s.saving_micros) };
        case 'cheaper_model':
          return {
            kind: 'cheaper model',
            workflow: s.workflow_id,
            model: s.model,
            cheaper_model: s.cheaper_model,
            saving: money(s.saving_micros),
          };
        case 'budget_change':
          return {
            kind: s.status === 'hit' ? 'budget reached' : 'budget will be reached',
            workflow: s.workflow_id ?? 'the whole workspace',
            on: s.hit_on,
          };
        case 'review_anomalies':
          return { kind: 'spend flags to review', count: s.count };
      }
    }),
  };
}

export function wordingMessages(i: AiInsights): readonly ChatMessage[] {
  return [
    {
      role: 'system',
      content: [
        'You write the weekly AI spend summary for an engineering team, as one short plain paragraph.',
        'Use only the facts in the JSON the user sends. Write every amount, percentage, count and date exactly as it appears there, in digits, and no other number. Never write a number, fraction or multiple as a word (such as two, half, double, a third or tenfold).',
        'Mention the spend and its change, the workflow that spent the most, and each suggestion. Do not add advice, links, lists or formatting.',
        `Stay under ${String(MAX_WORDED_CHARS)} characters.`,
      ].join(' '),
    },
    { role: 'user', content: JSON.stringify(wordingFacts(i)) },
  ];
}

/** Ids and model names may hold digits of their own; they are names, not figures. */
function names(i: AiInsights): string[] {
  const out = new Set<string>();
  for (const w of i.workflows) {
    out.add(w.workflow_id);
    if (w.top_model !== null) out.add(w.top_model);
  }
  for (const s of i.suggestions) {
    if ('workflow_id' in s && s.workflow_id !== null) out.add(s.workflow_id);
    if (s.kind === 'cheaper_model') {
      out.add(s.model);
      out.add(s.cheaper_model);
    }
  }
  // Longest first, so a name that contains another is taken out whole.
  // Only names with a letter: a bare number as a name would hide a figure.
  // Workflow ids are free text: a name holding a link, a tag or a non-ASCII digit stays in the
  // text, so the checks below still see it. A number word in a name ("two-step-checkout") is the
  // workspace's own wording, not the model's, so that name is still taken out.
  return [...out]
    .filter((n) => /[A-Za-z]/.test(n) && !LINK.test(n) && !OTHER_DIGIT.test(n))
    .sort((a, b) => b.length - a.length);
}

/** Every figure the facts hold, in the form a reader would see it. */
function allowedFigures(i: AiInsights, known: readonly string[]): Set<string> {
  const allowed = new Set<string>();
  for (const m of withoutNames(JSON.stringify(wordingFacts(i)), known).matchAll(FIGURE))
    allowed.add(normalise(m[0]));
  return allowed;
}

const withoutNames = (text: string, known: readonly string[]): string =>
  known.reduce((t, n) => t.split(n).join(' '), text);

// A date, an amount, a percentage or a plain number, with thousands commas allowed.
const FIGURE =
  /\d{4}-\d{2}-\d{2}|\$\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?%|\d[\d,]*(?:\.\d+)?/g;
const normalise = (figure: string): string => figure.replace(/[\s,]/g, '');

// Shown as plain text everywhere, but a link or markup in it would still read as one: tags,
// emphasis, a scheme, www., or a domain followed by a path or a common top-level domain.
const LINK =
  /[<>]|:\/\/|\bwww\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/|\.(?:com|net|org|io|ai|dev|app|co|me|xyz|ru|ly)\b|@[a-z0-9-]+\./i;
const MARKUP = new RegExp(`${LINK.source}|[*\`#[\\]~]|\\b_|_\\b`, 'i');
// A digit outside 0-9 (full-width, Arabic-Indic, superscript...) is a figure FIGURE can't read.
const OTHER_DIGIT = /(?![0-9])\p{N}/u;
// Figures spelled as words can't be checked against the facts, so they are refused. "one" stays
// allowed: "one workflow" is ordinary wording and every count in the facts is a digit anyway.
const NUMBER_WORD =
  /\b(?:zero|nil|\w+fold|thirds?|fourths?|fifths?|sixths?|sevenths?|eighths?|ninths?|tenths?|hundredths?|thousandths?|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|dozens?|half|halved|double[sd]?|twice|triple[sd]?|quadruple[sd]?|percent|quarter)\b/i;

/** The gateway answered but stopped at the token cap; a cut answer may have lost a figure. */
export class WordingCutOffError extends Error {
  constructor() {
    super('the wording was cut off at its token cap');
    this.name = 'WordingCutOffError';
  }
}

export type WordingCheck =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: WordingRefusal };

export type WordingRefusal =
  'empty' | 'too_long' | 'markup' | 'number_word' | 'missing_spend' | 'unknown_figure';

/**
 * Keeps a model's wording only if it is plain text, names the week's spend, and holds no figure
 * the facts don't. The reason is for the log; the text itself is never logged.
 */
export function checkWording(i: AiInsights, raw: string): WordingCheck {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (text === '') return { ok: false, reason: 'empty' };
  if (text.length > MAX_WORDED_CHARS) return { ok: false, reason: 'too_long' };
  const known = names(i);
  // Names go first, so a workflow id's underscore isn't taken for emphasis or its digits for figures.
  const plain = withoutNames(text, known);
  if (MARKUP.test(plain)) return { ok: false, reason: 'markup' };
  if (NUMBER_WORD.test(plain)) return { ok: false, reason: 'number_word' };
  if (OTHER_DIGIT.test(plain)) return { ok: false, reason: 'unknown_figure' };
  const allowed = allowedFigures(i, known);
  const found = [...plain.matchAll(FIGURE)].map((m) => normalise(m[0]));
  if (!found.includes(normalise(money(i.week_micros))))
    return { ok: false, reason: 'missing_spend' };
  if (found.some((f) => !allowed.has(f))) return { ok: false, reason: 'unknown_figure' };
  return { ok: true, text };
}

/** One chat call through a workspace route, as the workspace's run key (port; adapters/). */
export interface RouteChat {
  /** The model's text; throws when the gateway refuses or can't be reached. */
  complete(input: {
    readonly route: string;
    readonly apiKey: string;
    readonly messages: readonly ChatMessage[];
  }): Promise<string>;
}

export type WordingOutcome =
  | { readonly kind: 'worded'; readonly text: string; readonly route: string }
  | { readonly kind: 'template'; readonly reason: string };

/** Words a digest's summary, or says why the template stays (port; services/). */
export interface InsightWorder {
  word(insights: AiInsights): Promise<WordingOutcome>;
}
