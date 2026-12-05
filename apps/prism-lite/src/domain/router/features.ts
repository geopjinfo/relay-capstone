/**
 * Hand-written difficulty features for the `auto` router (REQ-527). Each is scaled to roughly
 * 0..1 and none reads anything but the prompt text, so the same prompt always scores the same.
 */
export const FEATURE_NAMES = [
  'length',
  'instruction_length',
  'payload_share',
  'reasoning_terms',
  'trivial_terms',
  'code',
  'math',
  'constraints',
  'questions',
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];
export type Features = Readonly<Record<FeatureName, number>>;

// Words that ask for judgment, a proof or a design. Matched on word starts, case-insensitive.
const REASONING =
  /\b(prove|proof|derive|why|explain|design|architect|trade-?offs?|compare|analy[sz]e|evaluate|critique|optimi[sz]e|complexity|debug|root cause|race|deadlock|concurren|invariant|algorithm|implement|refactor|recommend|justify|diagnos|hypothes|strateg|plan\b|plans\b|edge cases?|failure modes?|consisten|idempoten|scal(e|es|ing|able|ability)\b)/gi;

// Mechanical asks: the answer is a transformation or a lookup, not a judgment.
const TRIVIAL =
  /\b(translate|spell|fix (the )?typos?|fix the spelling|uppercase|lowercase|title case|convert|reformat|sort|extract|pull out|remove|count\b|rename|list\b|number each|shorten|summari[sz]e|rewrite|turn (this|these)|put (the|these)|make (this|every)|define|synonym|what is|what's|what does|who wrote|which|how many|how do you say)/gi;

const CODE = /```|=>|[{};]\s*$|\b(function|const|def|async|await|SELECT|INSERT)\b/gim;
const MATH =
  /[∫∑√^=]|\b(integral|derivative|gradient|probability|theorem|matrix|equation|log\(|O\(|prime)/gi;
const CONSTRAINT =
  /\b(must|should|without|ensure|at least|at most|under \d|deadline|guarantee|exactly|only if|step by step|walk through|include)\b/gi;

const count = (re: RegExp, text: string): number => text.match(re)?.length ?? 0;
const cap = (n: number, max: number): number => Math.min(n, max) / max;
const logScale = (n: number, max: number): number => Math.min(Math.log1p(n) / Math.log1p(max), 1);

/**
 * The instruction is the first paragraph, ending at a blank line or after a line that ends in a
 * colon; the rest is pasted material. A long paste under a one-line ask is the long-but-trivial
 * case the brief's eval sets as a trap. A short greeting paragraph is skipped first, so "Hi,"
 * isn't read as the whole ask.
 */
function split(text: string): { instruction: string; payload: string } {
  // A closed list: any short line ending in "!" would also swallow "Fix the typos!".
  const greeting =
    /^(hi|hello|hey|dear|thanks|thank you|good (morning|afternoon|evening))\b[^\n]{0,30}\s*\n\s*\n/i.exec(
      text,
    );
  const body = greeting === null ? text : text.slice(greeting[0].length);
  const at = body.search(/\n\s*\n|:[ \t]*\n/);
  if (at === -1) return { instruction: body, payload: '' };
  const cut = body[at] === ':' ? at + 1 : at;
  return { instruction: body.slice(0, cut), payload: body.slice(cut) };
}

/**
 * The latest user turn: it is the ask being answered now. Earlier turns and the system prompt
 * describe the conversation and the app, and would make every long chat look hard.
 */
export function promptText(
  messages: readonly { readonly role?: string; readonly content: string }[],
): string {
  return messages.filter((m) => m.role === undefined || m.role === 'user').at(-1)?.content ?? '';
}

export function extractFeatures(text: string): Features {
  const { instruction, payload } = split(text.trim());
  const total = instruction.length + payload.length;
  return {
    length: logScale(total, 8_000),
    instruction_length: logScale(instruction.length, 2_000),
    payload_share: total === 0 ? 0 : payload.length / total,
    // Reasoning words anywhere count: a hard ask often spreads its context over paragraphs.
    reasoning_terms: cap(count(REASONING, text), 6),
    // Trivial words count in the instruction only, so a pasted text can't make a hard ask look easy.
    trivial_terms: cap(count(TRIVIAL, instruction), 2),
    code: cap(count(CODE, text), 6),
    math: cap(count(MATH, text), 3),
    constraints: cap(count(CONSTRAINT, text), 4),
    questions: cap(count(/\?/g, instruction), 3),
  };
}
