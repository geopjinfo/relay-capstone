import { parseDefinition, validateDefinition, type WorkflowDefinition } from '@relay/engine';
import { asActive, type ActiveCatalog, type CatalogInput } from './active-catalog.js';
import { approvalGaps } from './graph.js';
import { MAX_QUESTION_LENGTH, MAX_QUESTIONS } from './prompt.js';

// The model proposes, this file decides (addons.md section 2, "The referee").

export type CompileIssueCode =
  | 'invalid_json'
  | 'invalid_shape'
  | 'invalid_definition'
  | 'invented_node_type'
  | 'approval_required'
  | 'secret_copied'
  | 'redaction_placeholder'
  // Publish validation's own codes pass through with this prefix, e.g. publish:dangling_reference.
  | `publish:${string}`;

export interface CompileIssue {
  readonly code: CompileIssueCode;
  readonly path: string;
  readonly message: string;
}

/** Values the server sets; nothing the model returns reaches them (REQ-105). */
export interface DraftIdentity {
  readonly id: string;
  readonly name: string;
  /** Used only when the trigger is a webhook. */
  readonly webhookSecret: string;
}

export type Candidate =
  | {
      readonly kind: 'workflow';
      readonly definition: WorkflowDefinition;
      readonly explanation: string;
      readonly warnings: readonly string[];
      /** Choices the description left open, when asked for (REQ-328); otherwise empty. */
      readonly questions?: readonly string[];
    }
  | {
      readonly kind: 'refusal';
      readonly reason: string;
      readonly missing_capabilities: readonly string[];
    };

type Judged =
  | { readonly ok: true; readonly candidate: Candidate }
  | { readonly ok: false; readonly issues: readonly CompileIssue[] };

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const fail = (code: CompileIssueCode, path: string, message: string): Judged => ({
  ok: false,
  issues: [{ code, path, message }],
});

/**
 * Where the first top-level JSON object in `text` ends (the index after its closing brace), or
 * undefined when `text` doesn't start with one that closes. Strings and escapes are skipped,
 * so a brace inside a string doesn't count.
 */
function objectEnd(text: string): number | undefined {
  if (!text.startsWith('{')) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return undefined;
}

// After a complete object, only stray closers may follow: models sometimes add one `}` too many
// (E-010). Anything else after the object is still an error.
const STRAY_CLOSERS = /^[\s}\]]*$/;

/**
 * The model's text as JSON: the whole answer, or one fenced ```json block, allowing stray
 * closing brackets after a complete object. The error is the parser's own, for the repair turn.
 */
export function readAnswer(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  const trimmed = text.trim();
  const body = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed)?.[1] ?? trimmed;
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (err) {
    const end = objectEnd(body);
    if (end !== undefined && STRAY_CLOSERS.test(body.slice(end))) {
      try {
        return { ok: true, value: JSON.parse(body.slice(0, end)) };
      } catch {
        // Not valid inside either; report the first error.
      }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The parsed answer, or undefined when it isn't JSON (see readAnswer). */
export function parseAnswer(text: string): unknown {
  const read = readAnswer(text);
  return read.ok ? read.value : undefined;
}

// Strings that look like a credential. `needsDigit` marks the shapes that ordinary prose can
// also take, such as "authorization" in "a Bearer authorization header" or "received" in "the
// token received"; a vendor prefix or an explicit `password:` label counts with or without one.
// `outsideUrls` marks the bare-run shapes, which a camelCase URL path can also take.
interface SecretPattern {
  readonly re: RegExp;
  readonly needsDigit: boolean;
  readonly outsideUrls: boolean;
}

const LABEL =
  '(?:secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)';

const SECRET_PATTERNS: readonly SecretPattern[] = [
  { re: /\bAKIA[0-9A-Z]{16}\b/g, needsDigit: false, outsideUrls: false },
  {
    re: /\b(?:whsec|sk|pk|rk|ghp|gho|github_pat|xox[abpr])[-_][A-Za-z0-9_-]{6,}/gi,
    needsDigit: false,
    outsideUrls: false,
  },
  { re: /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi, needsDigit: true, outsideUrls: false },
  // An explicit label: "api_key=hunter2", "password: correcthorse", "the secret is abc...".
  {
    re: new RegExp(`\\b${LABEL}\\b\\s*(?:is\\s+|[:=]\\s*)["']?([^\\s"',;]{6,})`, 'gi'),
    needsDigit: false,
    outsideUrls: false,
  },
  // A bare label followed by a word: "secret wJal..." counts, "token received" doesn't.
  {
    re: new RegExp(`\\b${LABEL}\\s+["']?([^\\s"',;]{6,})`, 'gi'),
    needsDigit: true,
    outsideUrls: false,
  },
  // A long letter-and-digit run, the shape of most generated keys.
  {
    re: /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g,
    needsDigit: true,
    outsideUrls: true,
  },
  // Base64 with / + =, as in an AWS secret key: upper, lower and a digit in one run.
  {
    re: /(?=[A-Za-z0-9+/=]*\d)(?=[A-Za-z0-9+/=]*[a-z])(?=[A-Za-z0-9+/=]*[A-Z])[A-Za-z0-9+/=]{30,}/g,
    needsDigit: true,
    outsideUrls: true,
  },
];

/** True when the match sits in a whitespace-delimited token that starts as a URL. */
function inUrl(text: string, index: number): boolean {
  const start = text.lastIndexOf(' ', index) + 1;
  return /^[("'<]?[a-z][a-z0-9+.-]*:\/\//i.test(text.slice(start));
}

/** Secret-looking substrings of the description, so the referee can refuse any echo of them. */
export function secretsIn(description: string): string[] {
  const text = description.replace(/\s/g, ' ');
  const found = new Set<string>();
  for (const { re, needsDigit, outsideUrls } of SECRET_PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (outsideUrls && inUrl(text, m.index)) continue;
      // Sentence punctuation after a value is prose, not key: "api_key=abc123." holds abc123.
      const value = (m[1] ?? m[0]).replace(/[.,;:!?)\]}]+$/, '');
      if (value.length >= 6 && (!needsDigit || /\d/.test(value))) found.add(value);
    }
  }
  return [...found];
}

// The api's redaction placeholder (SAD section 11). A draft that holds it would be refused by the
// create path, so it goes back to the model like any other rule.
const REDACTION_PLACEHOLDER = '[Redacted]';

function collectTypes(v: unknown, out: string[]): void {
  if (Array.isArray(v)) {
    for (const x of v) collectTypes(x, out);
  } else if (isRecord(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === 'type' && typeof x === 'string') out.push(x);
      collectTypes(x, out);
    }
  }
}

function judgeRefusal(raw: Readonly<Record<string, unknown>>): Judged {
  const extra = Object.keys(raw).filter(
    (k) => !['kind', 'reason', 'missing_capabilities'].includes(k),
  );
  if (extra.length > 0) {
    // A refusal that also sketches a workflow could smuggle invented types (EG §4).
    return fail(
      'invalid_shape',
      extra.join(','),
      'a refusal has only kind, reason and missing_capabilities',
    );
  }
  const { reason, missing_capabilities: missing } = raw;
  if (typeof reason !== 'string' || reason.trim() === '') {
    return fail('invalid_shape', 'reason', 'a refusal needs a non-empty reason');
  }
  if (
    !Array.isArray(missing) ||
    !missing.every((m): m is string => typeof m === 'string' && m !== '')
  ) {
    return fail(
      'invalid_shape',
      'missing_capabilities',
      'missing_capabilities must be an array of non-empty strings',
    );
  }
  return { ok: true, candidate: { kind: 'refusal', reason, missing_capabilities: missing } };
}

function stamp(workflow: Readonly<Record<string, unknown>>, identity: DraftIdentity): unknown {
  const trigger = isRecord(workflow.trigger) ? workflow.trigger : {};
  const type = trigger.type;
  // Only the trigger's type and cron come from the model; the secret is always the server's.
  const stamped =
    type === 'webhook'
      ? { type, secret: identity.webhookSecret }
      : type === 'schedule'
        ? { type, ...(trigger.cron === undefined ? {} : { cron: trigger.cron }) }
        : { type };
  return {
    id: identity.id,
    name: identity.name,
    trigger: stamped,
    entry: workflow.entry,
    limits: workflow.limits ?? { max_steps: 50 },
    nodes: workflow.nodes,
  };
}

/**
 * The questions a workflow answer asks, or the issue to send back. Unasked, any `questions` the
 * answer carries is ignored, as a replayed or stubbed answer may have one (REQ-328).
 */
function questionsOf(
  raw: unknown,
  asked: boolean,
): { ok: true; questions: readonly string[] } | { ok: false; issue: CompileIssue } {
  if (!asked || raw === undefined) return { ok: true, questions: [] };
  const bad = (message: string): { ok: false; issue: CompileIssue } => ({
    ok: false,
    issue: { code: 'invalid_shape', path: 'questions', message },
  });
  if (!Array.isArray(raw)) return bad('questions must be a list of strings, or []');
  const list: readonly unknown[] = raw;
  if (list.length > MAX_QUESTIONS) {
    return bad(`ask at most ${String(MAX_QUESTIONS)} questions; keep the ones that matter most`);
  }
  const questions: string[] = [];
  for (const q of list) {
    const text = typeof q === 'string' ? q.trim() : '';
    if (text === '') return bad('each question must be a non-empty string');
    if (text.length > MAX_QUESTION_LENGTH) {
      return bad(`each question must be at most ${String(MAX_QUESTION_LENGTH)} characters`);
    }
    questions.push(text);
  }
  return { ok: true, questions };
}

function judgeWorkflow(
  raw: Readonly<Record<string, unknown>>,
  active: ActiveCatalog,
  identity: DraftIdentity,
  asked: boolean,
): Judged {
  const { workflow, explanation } = raw;
  if (!isRecord(workflow)) return fail('invalid_shape', 'workflow', 'workflow must be an object');
  if (typeof explanation !== 'string' || explanation.trim() === '') {
    return fail('invalid_shape', 'explanation', 'a workflow needs a short explanation');
  }
  // A bad list is reported beside the workflow's own issues, so one repair round fixes both.
  const questions = questionsOf(raw.questions, asked);
  const asking: CompileIssue[] = questions.ok ? [] : [questions.issue];
  const parsed = parseDefinition(stamp(workflow, identity));
  if (!parsed.ok) {
    return {
      ok: false,
      issues: [
        ...asking,
        ...parsed.issues.map((i): CompileIssue => ({
          code: 'invalid_definition',
          path: i.path,
          message: i.message,
        })),
      ],
    };
  }
  const def = parsed.definition;
  const issues: CompileIssue[] = [...asking];
  const invented = new Set<string>();
  def.nodes.forEach((n, i) => {
    if (active.nodeSpec(n.type) === undefined) {
      const path = `nodes.${String(i)}.type`;
      invented.add(path);
      issues.push({
        code: 'invented_node_type',
        path,
        message: `"${n.type}" is not a catalog type; use one of ${active.nodeTypes.join(', ')} or refuse`,
      });
    }
  });
  // Validation is the pack's; an active extension type it can't take yet still fails here, as
  // publish would refuse it (REQ-560).
  const result = validateDefinition(def, active.pack);
  if (!result.ok) {
    for (const e of result.errors) {
      // An invented type is already reported above with a better message.
      if (e.code === 'invalid_node_type' && invented.has(e.path)) continue;
      issues.push({ code: `publish:${e.code}`, path: e.path, message: e.message });
    }
  }
  // An approval warning is a warning for people and a hard error for compiler output (REQ-101).
  // The limit notices (REQ-202) say what the engine doesn't enforce yet; no repair can fix them,
  // so they don't reject a candidate.
  for (const w of result.warnings) {
    if (w.code === 'limit_not_enforced' || w.code === 'ai_token_budget_zero') continue;
    issues.push({
      code: 'approval_required',
      path: w.path,
      message: `${w.message}; add an approval node before it`,
    });
  }
  // The engine's walk above knows pack types only. This one reads the active catalog, so an
  // extension type that requires approval stays refused ungated once publish takes it (REQ-561).
  const flagged = new Set(issues.filter((i) => i.code === 'approval_required').map((i) => i.path));
  for (const { index, gap } of approvalGaps(def, active)) {
    const path = `nodes.${String(index)}`;
    if (flagged.has(path)) continue;
    flagged.add(path);
    const id = def.nodes[index]?.id ?? '';
    issues.push({
      code: 'approval_required',
      path,
      message:
        gap === 'approval_path_missing'
          ? `"${id}" can be reached with no approval node before it; add an approval node before it`
          : `"${id}" can be reached after another sensitive step used the same approval; give it an approval node of its own`,
    });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    candidate: {
      kind: 'workflow',
      definition: def,
      explanation,
      warnings: result.warnings.map((w) => w.message),
      questions: questions.ok ? questions.questions : [],
    },
  };
}

/** Checks one model answer. Every rule applies to refusals too, where it can. */
export function judge(
  answer: string,
  ctx: {
    readonly catalog: CatalogInput;
    readonly identity: DraftIdentity;
    readonly secrets: readonly string[];
    /** Whether the prompt asked for questions (REQ-328). */
    readonly questions?: boolean;
  },
): Judged {
  const active = asActive(ctx.catalog);
  const read = readAnswer(answer);
  // The parser's message tells the model where its JSON broke, so a repair can fix it.
  if (!read.ok) {
    return fail(
      'invalid_json',
      '',
      `the answer is not valid JSON (${read.error.slice(0, 200)}); answer with exactly one JSON object and nothing else`,
    );
  }
  const raw = read.value;
  if (!isRecord(raw))
    return fail('invalid_json', '', 'answer with one JSON object and nothing else');
  const text = JSON.stringify(raw);
  const leaked = ctx.secrets.filter((s) => text.includes(s));
  if (leaked.length > 0) {
    return fail(
      'secret_copied',
      '',
      'the answer copies a credential from the description; never put credentials in a workflow',
    );
  }
  if (raw.kind !== 'refusal' && text.includes(REDACTION_PLACEHOLDER)) {
    return fail(
      'redaction_placeholder',
      '',
      `the answer contains ${REDACTION_PLACEHOLDER}; use a template from the payload instead`,
    );
  }
  if (raw.kind === 'refusal') {
    const types: string[] = [];
    collectTypes(raw, types);
    const triggers: readonly string[] = active.pack.triggerTypes;
    const invented = types.filter((t) => active.nodeSpec(t) === undefined && !triggers.includes(t));
    if (invented.length > 0) {
      return fail(
        'invented_node_type',
        '',
        `the refusal names types outside the catalog: ${invented.join(', ')}`,
      );
    }
    return judgeRefusal(raw);
  }
  if (raw.kind === 'workflow') {
    return judgeWorkflow(raw, active, ctx.identity, ctx.questions === true);
  }
  return fail('invalid_shape', 'kind', 'kind must be "workflow" or "refusal"');
}
