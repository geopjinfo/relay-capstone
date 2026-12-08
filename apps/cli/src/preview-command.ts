import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { narrate, narrationText, SimulateRequest, WorkflowDefinition } from '@relay/contract';
import { validateDefinition, type Catalog } from '@relay/engine';
import { DEFAULT_STEP_CEILING, simulateRequest } from '@relay/sandbox';
import { diffLines, redactLocal } from './definition-json.js';
import { EXIT, UsageError, type ExitCode } from './common.js';
import { gitOutput, previewRoots } from './git-repo.js';
import { ALL_FEATURES, describeEvent, fixtureProblems, packCatalog } from './test-command.js';
import { renderPreview, type CaseResult, type FileReport } from './preview-markdown.js';

/** Where test cases live: `relay/tests/<workflowId>/<case>.json`, each a `relay test` fixtures file. */
export const TESTS_DIR = join('relay', 'tests');
/** A preview is a review aid: past this many cases a workflow's rest are listed as not run. */
export const MAX_CASES = 20;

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
  for (const path of (untracked ?? '').split('\0')) if (path !== '') out.set(path, 'added');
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
  const { fixtures, problems } = fixtureProblems(text, { stopAfter: undefined });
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
  const end = result.events.at(-1);
  const passed = end?.type === 'end' && (end.status === 'succeeded' || end.status === 'stopped');
  return { name, status: passed ? 'passed' : 'failed', lines };
}

/** Case files for a workflow id, sorted, from the working tree. */
function caseFiles(root: string, id: string): string[] {
  try {
    return readdirSync(join(root, TESTS_DIR, id), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return [];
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
    const { definition } = parseDefinition(readFileSync(join(workflowsDir, name), 'utf8'));
    if (definition?.id === id) return relative(root, join(workflowsDir, name)).split(sep).join('/');
  }
  return null;
}

async function reportFile(
  catalog: Catalog,
  root: string,
  base: string,
  path: string,
  change: Change,
): Promise<FileReport> {
  const before = change === 'added' ? null : gitOutput(root, ['show', `${base}:${path}`]);
  const after = change === 'deleted' ? null : readFileSync(join(root, path), 'utf8');
  const old = parseDefinition(before).definition;
  const now = parseDefinition(after);
  const report = {
    path,
    change,
    diff: diffLines(redacted(before), redacted(after)),
    narration: {
      before: old === null ? null : narrationText(narrate(old)),
      after: now.definition === null ? null : narrationText(narrate(now.definition)),
    },
  };
  if (change === 'deleted') {
    return { ...report, id: old?.id ?? null, verdict: 'deleted', problems: [], cases: [] };
  }
  if (now.definition === null) {
    return { ...report, id: null, verdict: 'invalid', problems: now.problems, cases: [] };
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
      const text = readFileSync(join(root, TESTS_DIR, id, name), 'utf8');
      cases.push(await runCase(catalog, now.definition, name, text));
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

/**
 * `relay preview --base <ref>` (REQ-505): what a pull request does to the workflows kept in Git,
 * worked out offline. Every changed definition gets publish's checks, its diff, its narration
 * before and after, and its test cases simulated, as one Markdown comment.
 */
export async function previewCommand(
  io: { readonly out: (line: string) => void },
  opts: { readonly base: string; readonly out: string | undefined; readonly cwd: string },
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
  const files = new Map(
    [...changedPaths(roots.root, commit, workflowsRel)].filter(([p]) => p.endsWith('.json')),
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
    reports.push(await reportFile(catalog, roots.root, commit, path, change));
  }
  const markdown = renderPreview({ base: commit, reports });
  if (opts.out === undefined) io.out(markdown);
  else {
    writeFileSync(opts.out, `${markdown}\n`);
    for (const r of reports) {
      const cases = r.cases.map((c) => `${c.name} ${c.status}`).join(', ');
      io.out(`${r.path} ${r.change} ${r.verdict}${cases === '' ? '' : `: ${cases}`}`);
    }
  }
  const bad = reports.some(
    (r) => r.verdict === 'invalid' || r.cases.some((c) => c.status !== 'passed'),
  );
  return bad ? EXIT.failed : EXIT.ok;
}
