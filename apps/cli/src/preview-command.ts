import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { narrate, narrationText, SimulateRequest, WorkflowDefinition } from '@relay/contract';
import { validateDefinition, type Catalog } from '@relay/engine';
import {
  DEFAULT_STEP_CEILING,
  expectationMismatches,
  sendingNodeIds,
  simulateRequest,
} from '@relay/sandbox';
import { diffLines, redactLocal } from './definition-json.js';
import { EXIT, UsageError, type ExitCode } from './common.js';
import { gitOutput, previewRoots } from './git-repo.js';
import { ALL_FEATURES, describeEvent, fixtureProblems, packCatalog } from './test-command.js';
import { layoutPreview, totalsOf, type CaseResult, type FileReport } from './preview-markdown.js';

/** Where test cases live: `relay/tests/<workflowId>/<case>.json`, each a `relay test` fixtures file. */
export const TESTS_DIR = join('relay', 'tests');
/** A preview is a review aid: past this many cases a workflow's rest are listed as not run. */
export const MAX_CASES = 20;
/** A definition or case file larger than this is refused rather than read. */
export const MAX_FILE_BYTES = 1024 * 1024;

/**
 * The checkout comes from the pull request, fork included, so a file is read only when it is a
 * regular file whose real path is inside the repository: a symlink could otherwise pull any file
 * on the runner into a public comment.
 */
export function readInside(root: string, path: string): { text: string } | { problem: string } {
  const full = join(root, path);
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    return { problem: 'not found in the checkout' };
  }
  if (!stat.isFile()) return { problem: 'not a regular file (a symlink or folder is not read)' };
  if (stat.size > MAX_FILE_BYTES) return { problem: 'larger than 1 MiB' };
  const real = realpathSync(full);
  if (!real.startsWith(`${realpathSync(root)}${sep}`)) {
    return { problem: 'its folder leads outside the repository' };
  }
  return { text: readFileSync(real, 'utf8') };
}

type Change = FileReport['change'];

/** `git diff --name-status -z` pairs: status letter, then the path from the repository root. */
function changedPaths(root: string, base: string, dir: string): Map<string, Change> {
  const raw = gitOutput(root, ['diff', '--no-renames', '--name-status', '-z', base, '--', dir]);
  if (raw === null) throw new UsageError(`git diff against ${base} failed in ${root}`);
  const parts = raw.split('\0').filter((p) => p !== '');
  const out = new Map<string, Change>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] ?? '';
    const path = parts[i + 1] ?? '';
    out.set(path, status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'changed');
  }
  // Files never added to Git are new too, so a preview of an uncommitted checkout misses none.
  const untracked = gitOutput(root, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    dir,
  ]);
  if (untracked === null) throw new UsageError(`git ls-files failed in ${root}`);
  for (const path of untracked.split('\0')) if (path !== '') out.set(path, 'added');
  return out;
}

function parseDefinition(text: string | null): {
  readonly definition: WorkflowDefinition | null;
  readonly problems: readonly string[];
} {
  if (text === null) return { definition: null, problems: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { definition: null, problems: ['error invalid_request: (root): not valid JSON'] };
  }
  const parsed = WorkflowDefinition.safeParse(raw);
  if (parsed.success) return { definition: parsed.data, problems: [] };
  return {
    definition: null,
    problems: parsed.error.issues.map(
      (issue) => `error invalid_request: ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    ),
  };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

function redacted(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return redactLocal(asRecord(JSON.parse(text)));
  } catch {
    return undefined;
  }
}

async function runCase(
  catalog: Catalog,
  definition: WorkflowDefinition,
  name: string,
  text: string,
): Promise<CaseResult> {
  const { fixtures, expect, problems } = fixtureProblems(text, { stopAfter: undefined });
  if (problems.length > 0) {
    return { name, status: 'invalid', lines: problems.map((p) => `error invalid_request: ${p}`) };
  }
  const parsed = SimulateRequest.safeParse({ ...fixtures, definition });
  if (!parsed.success) {
    return {
      name,
      status: 'invalid',
      lines: parsed.error.issues.map(
        (i) => `error invalid_request: ${i.path.join('.') || '(root)'}: ${i.message}`,
      ),
    };
  }
  const lines: string[] = [];
  const result = await simulateRequest(catalog, parsed.data, {
    validation: ALL_FEATURES,
    stepCeiling: DEFAULT_STEP_CEILING,
    onEvent: (event) => {
      lines.push(describeEvent(event));
    },
    onError: (err) => {
      lines.push(`error: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  if (!result.ok) {
    const details = result.refusal.details.length > 0 ? result.refusal.details : [result.refusal];
    return { name, status: 'invalid', lines: details.map((d) => `error ${d.code}: ${d.message}`) };
  }
  const mismatches = expectationMismatches(
    result.events,
    expect,
    sendingNodeIds(parsed.data.definition, catalog),
  );
  for (const m of mismatches) lines.push(`expected ${m}`);
  return { name, status: mismatches.length === 0 ? 'passed' : 'failed', lines };
}

/** A workflow id that can name a tests folder. */
export const CASE_FOLDER_ID = /^[A-Za-z0-9_-]{1,100}$/;
const ID = CASE_FOLDER_ID;

/** Case files for a workflow id, sorted, from the working tree. */
export function caseFiles(root: string, id: string): string[] {
  // Only a plain id names a folder, so `../workflows` can't turn other files into test cases.
  if (!ID.test(id)) return [];
  const dir = join(root, TESTS_DIR, id);
  try {
    if (!realpathSync(dir).startsWith(`${realpathSync(root)}${sep}`)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if (
      err instanceof Error &&
      'code' in err &&
      (err.code === 'ENOENT' || err.code === 'ENOTDIR')
    ) {
      return [];
    }
    throw err;
  }
}

/** The workflow file in the working tree whose definition has this id, if any. */
function fileOfId(root: string, workflowsDir: string, id: string): string | null {
  let names: string[];
  try {
    names = readdirSync(workflowsDir).filter((n) => n.endsWith('.json'));
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    const path = relative(root, join(workflowsDir, name)).split(sep).join('/');
    const read = readInside(root, path);
    if ('text' in read && parseDefinition(read.text).definition?.id === id) return path;
  }
  return null;
}

/** The id of a file that isn't a valid definition, when it names one a tests folder could use. */
function rawId(text: string | null): string | null {
  if (text === null) return null;
  try {
    const id: unknown = asRecord(JSON.parse(text))['id'];
    return typeof id === 'string' && ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

async function reportFile(
  catalog: Catalog,
  root: string,
  base: string,
  path: string,
  change: Change,
): Promise<FileReport> {
  const before = change === 'added' ? null : gitOutput(root, ['show', `${base}:${path}`]);
  if (change !== 'added' && before === null) {
    throw new UsageError(`git show ${base.slice(0, 12)}:${path} failed in ${root}`);
  }
  const read = change === 'deleted' ? { text: null } : readInside(root, path);
  if ('problem' in read) {
    return {
      path,
      change,
      id: null,
      verdict: 'invalid',
      problems: [`error invalid_request: (root): ${read.problem}`],
      diff: [],
      narration: { before: null, after: null },
      cases: [],
    };
  }
  const after = read.text;
  // Too large to be a definition someone reviews; compared as if it had no earlier version.
  const old = parseDefinition(
    before !== null && before.length > MAX_FILE_BYTES ? null : before,
  ).definition;
  const now = parseDefinition(after);
  const report = {
    path,
    change,
    diff: diffLines(
      redacted(before !== null && before.length > MAX_FILE_BYTES ? null : before),
      redacted(after),
    ),
    narration: {
      before: old === null ? null : narrationText(narrate(old)),
      after: now.definition === null ? null : narrationText(narrate(now.definition)),
    },
  };
  if (change === 'deleted') {
    return { ...report, id: old?.id ?? null, verdict: 'deleted', problems: [], cases: [] };
  }
  if (now.definition === null) {
    const id = rawId(after);
    const notRun = id === null ? [] : caseFiles(root, id);
    return { ...report, id, verdict: 'invalid', problems: now.problems, cases: [], notRun };
  }
  const checked = validateDefinition(now.definition, catalog, ALL_FEATURES);
  const problems = [
    ...(checked.ok ? [] : checked.errors.map((e) => `error ${e.code}: ${e.message}`)),
    ...checked.warnings.map((w) => `warning ${w.code}: ${w.message}`),
  ];
  const id = now.definition.id;
  const names = caseFiles(root, id);
  const cases: CaseResult[] = [];
  if (checked.ok) {
    for (const name of names.slice(0, MAX_CASES)) {
      const file = readInside(root, join(TESTS_DIR, id, name));
      cases.push(
        'text' in file
          ? await runCase(catalog, now.definition, name, file.text)
          : { name, status: 'invalid', lines: [`error invalid_request: ${file.problem}`] },
      );
    }
  }
  return {
    ...report,
    id,
    verdict: checked.ok ? 'valid' : 'invalid',
    problems,
    cases,
    notRun: checked.ok ? names.slice(MAX_CASES) : names,
  };
}

/** Past this many lines a list says how many it left out; the comment can't show more anyway. */
const MAX_LINES = 1_000;
const MAX_LINE_CHARS = 2_000;
const capLine = (line: string): string =>
  line.length <= MAX_LINE_CHARS
    ? line
    : `${Array.from(line)
        .slice(0, MAX_LINE_CHARS - 3)
        .join('')}...`;
const capLines = (lines: readonly string[]): readonly string[] =>
  (lines.length <= MAX_LINES
    ? lines
    : [...lines.slice(0, MAX_LINES - 1), `... ${String(lines.length - MAX_LINES + 1)} more lines`]
  ).map(capLine);

function capped(r: FileReport): FileReport {
  return {
    ...r,
    problems: capLines(r.problems),
    diff: capLines(r.diff),
    cases: r.cases.map((c) => ({ ...c, lines: capLines(c.lines) })),
  };
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'error');

/** A job log line: JSON-quoted, so a path can't add a line or start a workflow command. */
const logged = (s: string): string => JSON.stringify(s);

/**
 * `relay preview --base <ref>` (REQ-505): what a pull request does to the workflows kept in Git,
 * worked out offline. Every changed definition gets publish's checks, its diff, its narration
 * before and after, and its test cases simulated, as one Markdown comment.
 */
export async function previewCommand(
  io: { readonly out: (line: string) => void },
  opts: {
    readonly base: string;
    readonly out: string | undefined;
    readonly json?: string | undefined;
    readonly cwd: string;
  },
  catalog: Catalog = packCatalog(),
): Promise<ExitCode> {
  if (opts.base === '' || opts.base.startsWith('-')) {
    throw new UsageError('--base must name a commit, such as the pull request base sha');
  }
  const roots = previewRoots(opts.cwd);
  const commit = gitOutput(roots.root, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${opts.base}^{commit}`,
  ]);
  if (commit === null || commit === '') {
    throw new UsageError(`${opts.base} is not a commit in ${roots.root}; fetch it first`);
  }
  const workflowsRel = relative(roots.root, roots.workflowsDir).split(sep).join('/');
  // Top level only, where `relay pull --all` writes and test cases find their workflow.
  const files = new Map(
    [...changedPaths(roots.root, commit, workflowsRel)].filter(
      ([p]) => p.endsWith('.json') && !p.slice(workflowsRel.length + 1).includes('/'),
    ),
  );
  // A changed test case previews its workflow even when the definition didn't change.
  const testIds = new Set(
    [...changedPaths(roots.root, commit, TESTS_DIR.split(sep).join('/'))].flatMap(([p]) => {
      const id = p.split('/')[2];
      return id === undefined ? [] : [id];
    }),
  );
  for (const id of testIds) {
    const path = fileOfId(roots.root, roots.workflowsDir, id);
    if (path !== null && !files.has(path)) files.set(path, 'tests');
  }

  const reports: FileReport[] = [];
  for (const [path, change] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    try {
      reports.push(capped(await reportFile(catalog, roots.root, commit, path, change)));
    } catch (err) {
      if (err instanceof UsageError) throw err;
      // A definition nested deep enough to exhaust the stack, say: one file fails, not the run.
      reports.push({
        path,
        change,
        id: null,
        verdict: 'invalid',
        problems: [`error invalid_request: (root): could not be previewed (${errorName(err)})`],
        diff: [],
        narration: { before: null, after: null },
        cases: [],
      });
    }
  }
  const layout = layoutPreview({ base: commit, reports });
  const markdown = layout.text;
  // For a comment posted by a job that never checks out the pull request (D-1597): only what
  // the comment shows, so the report stays within the bounds that job checks.
  if (opts.json !== undefined) {
    const report = {
      version: 1,
      base: commit,
      totals: totalsOf(reports),
      // An unchanged narration renders as one "no change" line, so it needn't carry the text,
      // which for a large workflow can pass the report's bounds.
      reports: layout.shown.map((r) =>
        r.narration.before !== null && r.narration.before === r.narration.after
          ? { ...r, narration: { before: '', after: '' } }
          : r,
      ),
      left: layout.left.slice(0, 10),
      leftCount: layout.left.length,
    };
    writeFileSync(opts.json, `${JSON.stringify(report)}\n`);
  }
  if (opts.out === undefined) io.out(markdown);
  else {
    writeFileSync(opts.out, `${markdown}\n`);
    for (const r of reports) {
      const cases = r.cases.map((c) => `${logged(c.name)} ${c.status}`).join(', ');
      io.out(`${logged(r.path)} ${r.change} ${r.verdict}${cases === '' ? '' : `: ${cases}`}`);
    }
  }
  const bad = reports.some(
    (r) => r.verdict === 'invalid' || r.cases.some((c) => c.status !== 'passed'),
  );
  return bad ? EXIT.failed : EXIT.ok;
}
