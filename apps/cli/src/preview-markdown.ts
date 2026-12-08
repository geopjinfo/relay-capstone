/** The marker the Action finds its own comment by, so each push edits it rather than adding one. */
export const PREVIEW_MARKER = '<!-- relay-preview -->';
/** GitHub refuses a comment over 65,536 characters; the rest leaves room for the closing note. */
export const MAX_COMMENT_CHARS = 60_000;
/** Room kept for the closing note: ten names of at most 60 characters, each escaped. */
const NOTE_RESERVE = 10 * 60 * 10 + 400;

export interface CaseResult {
  readonly name: string;
  readonly status: 'passed' | 'failed' | 'invalid';
  readonly lines: readonly string[];
}

export interface FileReport {
  readonly path: string;
  /** `tests`: only the workflow's test cases changed. */
  readonly change: 'added' | 'changed' | 'deleted' | 'tests';
  readonly id: string | null;
  readonly verdict: 'valid' | 'invalid' | 'deleted';
  readonly problems: readonly string[];
  readonly diff: readonly string[];
  readonly narration: { readonly before: string | null; readonly after: string | null };
  readonly cases: readonly CaseResult[];
  /** Cases past the cap, or every case of an invalid definition. */
  readonly notRun?: readonly string[] | undefined;
}

// Pull request content is untrusted: control and bidi characters could disguise a line.
const UNSAFE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const clean = (s: string): string => s.replace(UNSAFE, ' ');

/**
 * Inline text from the pull request, on one line and as code. Markdown is still parsed between
 * inline HTML tags, so every character but letters, digits, space, `/` and `-` becomes an
 * entity: no emphasis, link, autolink (`www.` needs its dots), mention or line break survives.
 */
function code(s: string, max = 200): string {
  const chars = Array.from(clean(s).replace(/\s/g, ' '));
  const shown = chars.length > max ? [...chars.slice(0, max - 3), '.', '.', '.'] : chars;
  const escaped = shown
    .map((c) => (/^[A-Za-z0-9 /-]$/.test(c) ? c : `&#${String(c.codePointAt(0) ?? 32)};`))
    .join('');
  return `<code>${escaped}</code>`;
}

/** A fenced block a line of content can't close: the fence is longer than any backtick run. */
function fenced(lines: readonly string[], lang = ''): string {
  const body = lines.map(clean).join('\n');
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

/** Lines in both, then `-` and `+`, from a longest common subsequence; whole swap when too big. */
export function lineDiff(before: readonly string[], after: readonly string[]): string[] {
  const n = before.length;
  const m = after.length;
  if (n * m > 250_000) return [...before.map((l) => `- ${l}`), ...after.map((l) => `+ ${l}`)];
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i] ?? [];
    const below = lcs[i + 1] ?? [];
    for (let j = m - 1; j >= 0; j--) {
      row[j] =
        before[i] === after[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) {
      out.push(`  ${before[i] ?? ''}`);
      i++;
      j++;
    } else if (i < n && (j >= m || (lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0))) {
      out.push(`- ${before[i] ?? ''}`);
      i++;
    } else {
      out.push(`+ ${after[j] ?? ''}`);
      j++;
    }
  }
  return out;
}

const CHANGE_WORD: Record<FileReport['change'], string> = {
  added: 'added',
  changed: 'changed',
  deleted: 'deleted',
  tests: 'test cases changed',
};

function narrationSection(r: FileReport): string[] {
  const { before, after } = r.narration;
  if (before === null && after === null) return [];
  const lines =
    before === null || after === null
      ? (after ?? before ?? '').split('\n').map((l) => `${after === null ? '-' : '+'} ${l}`)
      : lineDiff(before.split('\n'), after.split('\n'));
  if (before !== null && before === after) {
    return ['How it reads: no change.', ''];
  }
  return ['How it reads:', '', fenced(lines, 'diff'), ''];
}

function caseSection(r: FileReport): string[] {
  const out: string[] = [];
  if (r.cases.length > 0) out.push('Test cases:', '');
  for (const c of r.cases) {
    out.push(
      `<details><summary>${code(c.name)} ${c.status}</summary>`,
      '',
      fenced(c.lines),
      '',
      '</details>',
      '',
    );
  }
  const notRun = r.notRun ?? [];
  if (notRun.length > 0) {
    const why = r.verdict === 'invalid' ? 'the definition is invalid' : 'over the cap per workflow';
    out.push(`Not run (${why}): ${notRun.map((n) => code(n)).join(', ')}`, '');
  }
  return out;
}

function fileSection(r: FileReport): string {
  const verdict = r.verdict === 'deleted' ? '' : `, ${r.verdict}`;
  const out = [`#### ${code(r.path)}: ${CHANGE_WORD[r.change]}${verdict}`, ''];
  if (r.problems.length > 0) out.push(fenced(r.problems), '');
  if (r.diff.length > 0) {
    out.push(
      `<details><summary>Definition diff (${String(r.diff.length)} ${r.diff.length === 1 ? 'change' : 'changes'})</summary>`,
      '',
      fenced(r.diff, 'diff'),
      '',
      '</details>',
      '',
    );
  }
  out.push(...narrationSection(r), ...caseSection(r));
  return out.join('\n');
}

/** The counts the summary line shows, over every workflow, shown in the comment or not. */
export interface PreviewTotals {
  readonly workflows: number;
  readonly valid: number;
  readonly invalid: number;
  readonly deleted: number;
  readonly cases: number;
  readonly passed: number;
}

export function totalsOf(reports: readonly FileReport[]): PreviewTotals {
  const count = (v: FileReport['verdict']): number => reports.filter((r) => r.verdict === v).length;
  const cases = reports.flatMap((r) => r.cases);
  return {
    workflows: reports.length,
    valid: count('valid'),
    invalid: count('invalid'),
    deleted: count('deleted'),
    cases: cases.length,
    passed: cases.filter((c) => c.status === 'passed').length,
  };
}

function summary(base: string, t: PreviewTotals): string {
  if (t.workflows === 0) return `No workflow changes against ${code(base.slice(0, 12))}.`;
  const parts = [`${String(t.valid)} valid`, `${String(t.invalid)} invalid`];
  if (t.deleted > 0) parts.push(`${String(t.deleted)} deleted`);
  const caseText =
    t.cases === 0
      ? 'no test cases'
      : `${String(t.cases)} test cases, ${String(t.passed)} passed, ${String(t.cases - t.passed)} failed`;
  const noun = t.workflows === 1 ? 'workflow' : 'workflows';
  return `${String(t.workflows)} ${noun} changed against ${code(base.slice(0, 12))}: ${parts.join(', ')}; ${caseText}.`;
}

export interface PreviewInput {
  readonly base: string;
  /** The workflows to show, in order, while they fit. */
  readonly reports: readonly FileReport[];
  /** Counts over every workflow; worked out from `reports` when absent. */
  readonly totals?: PreviewTotals | undefined;
  /** Workflows already left out, by path (the first ten), and how many in all. */
  readonly left?: readonly string[] | undefined;
  readonly leftCount?: number | undefined;
}

/**
 * The preview comment, and which workflows it shows. Sections are added whole until the next
 * would pass the size limit; the rest are named in a closing line, and the job log lists each.
 */
export function layoutPreview(input: PreviewInput): {
  readonly text: string;
  readonly shown: readonly FileReport[];
  readonly left: readonly string[];
} {
  const totals = input.totals ?? totalsOf(input.reports);
  const head = [PREVIEW_MARKER, '### Relay preview', '', summary(input.base, totals), ''];
  let text = head.join('\n');
  const shown: FileReport[] = [];
  const left: string[] = [];
  for (const r of input.reports) {
    const section = `\n${fileSection(r)}`;
    if (left.length === 0 && text.length + section.length <= MAX_COMMENT_CHARS - NOTE_RESERVE) {
      text += section;
      shown.push(r);
    } else left.push(r.path);
  }
  const named = [...(input.left ?? []), ...left];
  const count = (input.leftCount ?? input.left?.length ?? 0) + left.length;
  if (count > 0) {
    const names = named
      .slice(0, 10)
      .map((p) => code(p, 60))
      .join(', ');
    const more = count > 10 ? ` and ${String(count - 10)} more` : '';
    text += `\n\nNot shown, the comment would be too long: ${names}${more}. The job log lists the result of each.`;
  }
  return { text, shown, left };
}

export const renderPreview = (input: PreviewInput): string => layoutPreview(input).text;
