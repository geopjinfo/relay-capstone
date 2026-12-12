// pnpm docs:check [--base <ref>] (REQ-577): the doc rules every PR follows, checked so a PR can't
// merge with a REQ untracked, a src change missing from the CHANGELOG, a dead internal link or a
// known limitation that v2 closed but the README still states. ci-local.sh runs it with its base.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });

/** Traceability rows as cells; the matrix is one table with one line per row. */
export function traceabilityRows(text) {
  return text
    .split('\n')
    .filter((l) => /^\| REQ-\d{3}[a-z]? \|/.test(l))
    .map((l) =>
      l
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim()),
    )
    .map((c) => ({
      id: c[0],
      decisions: c[4] ?? '',
      tests: c[8] ?? '',
      evidence: c[9] ?? '',
      status: c[10] ?? '',
    }));
}

/** Test-file paths in a Test files cell; `none`, `none yet` and `none (...)` mean there are none. */
const testPaths = (cell) =>
  cell === '' || cell.startsWith('none') ? [] : cell.split(',').map((s) => s.trim());

const STATUSES = ['done', 'manual', 'not built', 'deferred'];

/** Every spec id has one row; a done row lists tests that exist and name the id; a manual row names its proof. */
export function checkTraceability(root) {
  const spec = readFileSync(join(root, 'specs/requirements.md'), 'utf8');
  const specIds = [...spec.matchAll(/^### (REQ-\d{3}[a-z]?) /gm)].map((m) => m[1]);
  const rows = traceabilityRows(readFileSync(join(root, 'docs/traceability.md'), 'utf8'));
  const problems = [];
  const seen = new Map();
  for (const r of rows) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  for (const id of specIds)
    if (!seen.has(id)) problems.push(`${id}: in specs but has no traceability row`);
  for (const [id, n] of seen) {
    if (!specIds.includes(id)) problems.push(`${id}: has a traceability row but no specs section`);
    if (n > 1) problems.push(`${id}: has ${String(n)} traceability rows`);
  }
  for (const r of rows) {
    if (!STATUSES.includes(r.status))
      problems.push(`${r.id}: status '${r.status}' is not ${STATUSES.join(', ')}`);
    const paths = testPaths(r.tests);
    for (const p of paths) {
      const file = join(root, p);
      if (!existsSync(file)) problems.push(`${r.id}: test file ${p} does not exist`);
      else if (!readFileSync(file, 'utf8').includes(r.id))
        problems.push(`${r.id}: ${p} never names ${r.id}`);
    }
    if (r.status === 'done' && paths.length === 0)
      problems.push(`${r.id}: done, but lists no test file`);
    if (r.status === 'manual' && (r.evidence === '' || r.evidence === 'none'))
      problems.push(`${r.id}: manual, but names no drill or check`);
    if (r.status === 'deferred' && !/D-\d+/.test(r.decisions))
      problems.push(`${r.id}: deferred, but cites no D-entry`);
  }
  return problems;
}

/** The text of the `## [Unreleased]` section, up to the next release heading. */
export function unreleased(changelog) {
  const m = /^## \[Unreleased\]\n([\s\S]*?)(?=^## \[|(?![\s\S]))/m.exec(changelog);
  return m?.[1] ?? '';
}

const SRC = /^(apps|packages)\/[^/]+\/src\//;

/** A change under any app's or package's src/ since `base` comes with a CHANGELOG [Unreleased] edit. */
export function checkChangelog(root, base) {
  const changed = git(root, ['diff', '--name-only', `${base}...HEAD`])
    .split('\n')
    .filter(Boolean);
  const src = changed.filter((f) => SRC.test(f));
  if (src.length === 0) return [];
  const before = unreleased(git(root, ['show', `${base}:CHANGELOG.md`]));
  const after = unreleased(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'));
  if (before !== after) return [];
  return [
    `CHANGELOG [Unreleased] is unchanged since ${base}, but src changed: ${src.slice(0, 3).join(', ')}${src.length > 3 ? ', ...' : ''}`,
  ];
}

// Logs and generated pages change in nearly every PR; their review is the PR's, not a dated read.
const UNDATED = new Set([
  'CHANGELOG.md',
  'DECISIONS.md',
  'EXPERIMENTS.md',
  'specs/requirements.md',
  'docs/traceability.md',
  'docs/proof.md',
]);
const VETTED = /<!-- doc: vetted (\d{4}-\d{2}-\d{2}) -->/;

/** Today as vetted headers write it: the Gulf (UTC+4) calendar date, YYYY-MM-DD. */
export function vettedToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(now);
}

/**
 * A vetted doc whose text changed since `base` carries a new vetted date (PLAYBOOK section 12).
 * The date has day resolution, so a base vetted today can't get newer: keeping it passes (D-2927).
 */
export function checkVetted(root, base, today = vettedToday()) {
  let diff;
  try {
    diff = git(root, ['diff', '--name-only', '--diff-filter=M', `${base}...HEAD`]);
  } catch (err) {
    return [
      `can't diff against ${base} (${err.status ?? 'error'}), so no vetted date was compared`,
    ];
  }
  const changed = diff
    .split('\n')
    .filter((f) => f.endsWith('.md') && !f.startsWith('pack/') && !UNDATED.has(f));
  const problems = [];
  for (const f of changed) {
    let baseText;
    try {
      baseText = git(root, ['show', `${base}:${f}`]);
    } catch (err) {
      problems.push(
        `${f}: can't read it at ${base} (${err.status ?? 'error'}), so its vetted date wasn't compared`,
      );
      continue;
    }
    const before = VETTED.exec(baseText)?.[1];
    const after = VETTED.exec(readFileSync(join(root, f), 'utf8'))?.[1];
    if (before !== undefined && after === before && before !== today)
      problems.push(`${f} changed since ${base} but is still vetted ${before}`);
  }
  return problems;
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens, -1, -2 for repeats. */
export function anchorsOf(markdown) {
  const anchors = new Set();
  const counts = new Map();
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const text = (m[1] ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '');
    const slug = text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/ /g, '-');
    const n = counts.get(slug) ?? 0;
    counts.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${String(n)}`);
  }
  for (const m of markdown.matchAll(/<a (?:name|id)="([^"]+)"/g)) anchors.add(m[1]);
  return anchors;
}

/**
 * Relative links in tracked Markdown (pack/ is provided and left out) point at a file that
 * exists, and an anchor into a Markdown file names one of its headings. Code spans and fenced
 * blocks are skipped, since they show link syntax rather than link.
 */
export function checkLinks(root, files) {
  const cache = new Map();
  const anchorsFor = (file) => {
    if (!cache.has(file)) cache.set(file, anchorsOf(readFileSync(join(root, file), 'utf8')));
    return cache.get(file);
  };
  const problems = [];
  for (const file of files) {
    let fence = false;
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*(```|~~~)/.test(line)) fence = !fence;
        if (fence) return;
        for (const m of line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
          const target = m[1] ?? '';
          if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
          const [path = '', anchor] = target.split('#');
          // posix, so the reported path is repo-relative with / on every platform; fs accepts it on Windows
          const resolved =
            path === '' ? file : posix.normalize(posix.join(posix.dirname(file), decodeURI(path)));
          const where = `${file}:${String(i + 1)}`;
          if (!existsSync(join(root, resolved)))
            problems.push(`${where}: ${target} does not exist`);
          else if (anchor && resolved.endsWith('.md') && !anchorsFor(resolved).has(anchor))
            problems.push(`${where}: ${resolved} has no heading #${anchor}`);
        }
      });
  }
  return problems;
}

/** The v2 outcomes the plan's limitations table uses. */
export const OUTCOMES = [
  'Closed',
  'Closed for showcases',
  'Reduced',
  'Reduced (gateway path)',
  'Stays (by design)',
];
const TAG = /<!-- v2: ([^;]+); (REQ-\d{3}[a-z]?(?:, REQ-\d{3}[a-z]?)*)(; updated)? -->\s*$/;

/**
 * Each README known limitation carries the v2 outcome and the REQs the plan gives it, as
 * `<!-- v2: Closed; REQ-268 -->`. Once every one of those REQs is done, the bullet has to be
 * revised for what the production profile does now and the tag marked `; updated`, so the
 * README never states a limitation that v2 has closed.
 */
export function checkLimitations(readme, traceability) {
  const section = /^## Known limitations\n([\s\S]*?)(?=^## )/m.exec(readme)?.[1] ?? '';
  const bullets = section.split('\n').filter((l) => l.startsWith('- '));
  if (bullets.length === 0) return ['README: no Known limitations section with bullets'];
  const done = new Set(
    traceabilityRows(traceability)
      .filter((r) => r.status === 'done')
      .map((r) => r.id),
  );
  const problems = [];
  bullets.forEach((b, i) => {
    const label = `README known limitation ${String(i + 1)} (${b.slice(2, 50)}...)`;
    const m = TAG.exec(b);
    if (!m) {
      problems.push(`${label}: no <!-- v2: <outcome>; REQ-... --> tag`);
      return;
    }
    const outcome = m[1] ?? '';
    const reqs = (m[2] ?? '').split(', ');
    if (!OUTCOMES.includes(outcome))
      problems.push(`${label}: outcome '${outcome}' is not one of ${OUTCOMES.join(', ')}`);
    if (!outcome.startsWith('Stays') && m[3] === undefined && reqs.every((r) => done.has(r)))
      problems.push(
        `${label}: ${reqs.join(', ')} are done; revise the bullet for the production profile and mark the tag '; updated'`,
      );
  });
  return problems;
}

export function docsCheck(root, base) {
  const markdown = git(root, ['ls-files', '*.md'])
    .split('\n')
    .filter((f) => f !== '' && !f.startsWith('pack/'));
  return {
    traceability: checkTraceability(root),
    changelog: base === null ? [] : checkChangelog(root, base),
    vetted: base === null ? [] : checkVetted(root, base),
    links: checkLinks(root, markdown),
    limitations: checkLimitations(
      readFileSync(join(root, 'README.md'), 'utf8'),
      readFileSync(join(root, 'docs/traceability.md'), 'utf8'),
    ),
  };
}

/** One status line per check plus its problems; a problem in any check fails (D-2730). */
export function summarize(results) {
  const lines = [];
  let failed = false;
  for (const [name, problems] of Object.entries(results)) {
    lines.push(`${problems.length === 0 ? 'pass' : 'FAIL'}  ${name}`);
    for (const p of problems) lines.push(`      ${p}`);
    if (problems.length > 0) failed = true;
  }
  return { lines, failed };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf('--base');
  const base = i > 0 ? (process.argv[i + 1] ?? 'main') : 'main';
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const results = docsCheck(root, base);
  const { lines, failed } = summarize(results);
  for (const l of lines) console.log(l);
  if (failed) process.exit(1);
}
