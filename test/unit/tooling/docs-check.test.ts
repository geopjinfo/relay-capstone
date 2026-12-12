import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  anchorsOf,
  checkChangelog,
  checkLimitations,
  checkLinks,
  checkTraceability,
  checkVetted,
  docsCheck,
  summarize,
  unreleased,
  vettedToday,
} from '../../../scripts/docs-check.mjs';

const repo = fileURLToPath(new URL('../../..', import.meta.url));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A throwaway tree with the given files. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-docs-check-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const rowWithSource = (
  id: string,
  source: string,
  tests: string,
  evidence: string,
  status: string,
): string =>
  `| ${id} | t | v2 Must | A | ${source} | SAD 6 | m | unit | ${tests} | ${evidence} | ${status} |`;
const row = (id: string, tests: string, evidence: string, status: string): string =>
  rowWithSource(id, 'v2 G0', tests, evidence, status);

describe('docs:check on this repo', () => {
  it('REQ-577: the repo passes every check except the CHANGELOG one, which needs a base', () => {
    expect(docsCheck(repo, null)).toEqual({
      traceability: [],
      changelog: [],
      vetted: [],
      links: [],
      limitations: [],
    });
  });

  it('REQ-577: ci:local runs it with its base, as node so ci.yml needs no new step', () => {
    const local = readFileSync(join(repo, 'scripts/ci-local.sh'), 'utf8');
    expect(local).toContain(
      'run "docs:check since $base" node scripts/docs-check.mjs --base "$base"',
    );
    expect(readFileSync(join(repo, 'package.json'), 'utf8')).toContain(
      '"docs:check": "node scripts/docs-check.mjs"',
    );
    expect(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8')).not.toContain(
      'docs-check',
    );
  });

  it('REQ-577: run as node from its own path, a dead link fails it on every OS, Windows included', () => {
    const root = tree({
      'README.md': '# R\n\nSee [gone](gone.md).\n',
      'specs/requirements.md': '# Requirements\n',
      'docs/traceability.md': '# Traceability\n',
    });
    const g = (...args: string[]) =>
      execFileSync('git', [
        '-C',
        root,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.invalid',
        ...args,
      ]);
    g('init', '-q');
    g('add', 'README.md', 'specs/requirements.md', 'docs/traceability.md');
    g('commit', '-q', '-m', 'docs');
    const run = spawnSync(
      process.execPath,
      [join(repo, 'scripts/docs-check.mjs'), '--base', 'HEAD'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(run.stdout).toContain('FAIL  links');
    expect(run.stdout).toContain('README.md:3: gone.md does not exist');
    expect(run.status).toBe(1);
  });

  it('REQ-577: no script builds its main-guard URL by hand, which never matches a Windows path', () => {
    const scripts = readdirSync(join(repo, 'scripts')).filter((f) => /\.[cm]?[jt]s$/.test(f));
    const handBuilt = scripts.filter((f) =>
      readFileSync(join(repo, 'scripts', f), 'utf8').includes('`file://${process.argv[1]}`'),
    );
    expect(handBuilt).toEqual([]);
  });
});

describe('traceability', () => {
  const spec = '### REQ-300 A (v2 Must, G0)\n- x\n\n### REQ-301 B (v2 Must, G0)\n- y\n';

  it('REQ-586: the infrastructure rows use supported statuses and their evidence files name the requirement', () => {
    expect(checkTraceability(repo).filter((problem) => /^REQ-586[a-z]?:/.test(problem))).toEqual(
      [],
    );
  });

  it('REQ-577: every spec id has one row, and a done row lists a test that exists and names the id', () => {
    const root = tree({
      'specs/requirements.md': spec,
      'docs/traceability.md': [
        row('REQ-300', 'test/a.test.ts', 'none', 'done'),
        row('REQ-301', 'test/b.test.ts', 'none', 'done'),
        row('REQ-302', 'none', 'none', 'not built'),
      ].join('\n'),
      'test/a.test.ts': "it('REQ-300: works')",
      'test/b.test.ts': "it('REQ-299: something else')",
    });
    expect(checkTraceability(root)).toEqual([
      'REQ-302: has a traceability row but no specs section',
      'REQ-301: test/b.test.ts never names REQ-301',
    ]);
  });

  it('REQ-577: a missing row, a missing test file, a done row with no test and a manual row with no proof all fail', () => {
    const root = tree({
      'specs/requirements.md': `${spec}\n### REQ-303 C (v2 Must, G0)\n`,
      'docs/traceability.md': [
        row('REQ-300', 'test/gone.test.ts', 'none', 'done'),
        row('REQ-301', 'none', 'none', 'done'),
        row('REQ-301', 'none (manual)', 'none', 'manual'),
      ].join('\n'),
    });
    expect(checkTraceability(root)).toEqual([
      'REQ-303: in specs but has no traceability row',
      'REQ-301: has 2 traceability rows',
      'REQ-300: test file test/gone.test.ts does not exist',
      'REQ-301: done, but lists no test file',
      'REQ-301: manual, but names no drill or check',
    ]);
  });

  it('REQ-577: a deferred row with a decision id passes', () => {
    const root = tree({
      'specs/requirements.md': spec,
      'docs/traceability.md': [
        rowWithSource('REQ-300', 'v2 G0, D-2195', 'none', 'none', 'deferred'),
        row('REQ-301', 'none', 'none', 'not built'),
      ].join('\n'),
    });
    expect(checkTraceability(root)).toEqual([]);
  });

  it('REQ-577: a deferred row without a decision id is reported', () => {
    const root = tree({
      'specs/requirements.md': spec,
      'docs/traceability.md': [
        rowWithSource('REQ-300', 'v2 G0', 'none', 'none', 'deferred'),
        row('REQ-301', 'none', 'none', 'not built'),
      ].join('\n'),
    });
    expect(checkTraceability(root)).toEqual(['REQ-300: deferred, but cites no D-entry']);
  });
});

describe('CHANGELOG', () => {
  function gitRepo(): string {
    const root = tree({
      'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n### Added\n- old\n\n## [1.0.0]\n- first\n',
      'apps/api/src/a.ts': 'export {};\n',
      'docs/x.md': 'x\n',
    });
    const g = (...args: string[]) =>
      execFileSync('git', [
        '-C',
        root,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.invalid',
        ...args,
      ]);
    g('init', '-q', '-b', 'main');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    g('checkout', '-q', '-b', 'feature/x');
    return root;
  }
  const commit = (root: string, files: Record<string, string>) => {
    for (const [p, t] of Object.entries(files)) writeFileSync(join(root, p), t);
    execFileSync('git', ['-C', root, 'add', '.']);
    execFileSync('git', [
      '-C',
      root,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      'commit',
      '-q',
      '-m',
      'c',
    ]);
  };

  it('REQ-577: a src change with no [Unreleased] edit fails; docs-only changes and a real entry pass', () => {
    const root = gitRepo();
    commit(root, { 'docs/x.md': 'y\n' });
    expect(checkChangelog(root, 'main')).toEqual([]);
    commit(root, { 'apps/api/src/a.ts': 'export const a = 1;\n' });
    expect(checkChangelog(root, 'main')).toEqual([
      'CHANGELOG [Unreleased] is unchanged since main, but src changed: apps/api/src/a.ts',
    ]);
    // An edit to an older release section doesn't count.
    commit(root, {
      'CHANGELOG.md':
        '# Changelog\n\n## [Unreleased]\n\n### Added\n- old\n\n## [1.0.0]\n- first, fixed\n',
    });
    expect(checkChangelog(root, 'main')).toHaveLength(1);
    commit(root, {
      'CHANGELOG.md':
        '# Changelog\n\n## [Unreleased]\n\n### Added\n- new\n- old\n\n## [1.0.0]\n- first, fixed\n',
    });
    expect(checkChangelog(root, 'main')).toEqual([]);
  });

  it('REQ-577: a vetted doc edited since the base needs a new vetted date; logs and new files are exempt', () => {
    const root = gitRepo();
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
    git('checkout', '-q', 'main');
    commit(root, {
      'docs/guide.md': '<!-- doc: vetted 2026-12-01 -->\n# Guide\n',
      'DECISIONS.md': '<!-- doc: vetted 2026-12-01 -->\n# Decisions\n',
    });
    git('checkout', '-q', '-B', 'feature/x');
    commit(root, {
      'docs/new.md': '<!-- doc: vetted 2026-12-01 -->\n# New\n',
      'DECISIONS.md': '<!-- doc: vetted 2026-12-01 -->\n# Decisions\n- D-1\n',
    });
    expect(checkVetted(root, 'main')).toEqual([]);
    commit(root, { 'docs/guide.md': '<!-- doc: vetted 2026-12-01 -->\n# Guide\nMore.\n' });
    expect(checkVetted(root, 'main')).toEqual([
      'docs/guide.md changed since main but is still vetted 2026-12-01',
    ]);
    commit(root, { 'docs/guide.md': '<!-- doc: vetted 2026-12-11 -->\n# Guide\nMore.\n' });
    expect(checkVetted(root, 'main')).toEqual([]);
  });

  it('REQ-577: a second edit on the day the base was vetted may keep that date (#1315)', () => {
    const root = gitRepo();
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
    git('checkout', '-q', 'main');
    commit(root, { 'docs/guide.md': '<!-- doc: vetted 2026-12-12 -->\n# Guide\n' });
    git('checkout', '-q', '-B', 'feature/x');
    commit(root, { 'docs/guide.md': '<!-- doc: vetted 2026-12-12 -->\n# Guide\nMore.\n' });
    expect(checkVetted(root, 'main', '2026-12-12')).toEqual([]);
    // The next day the same date is stale again.
    expect(checkVetted(root, 'main', '2026-12-13')).toEqual([
      'docs/guide.md changed since main but is still vetted 2026-12-12',
    ]);
  });

  it('REQ-577: today for the vetted check is the Gulf date the headers are written in', () => {
    expect(vettedToday(new Date('2026-12-11T20:29:19Z'))).toBe('2026-12-12');
    expect(vettedToday(new Date('2026-12-11T19:59:59Z'))).toBe('2026-12-11');
  });

  it('REQ-577: a stale vetted date fails docs:check like any other problem (D-2730)', () => {
    expect(summarize({ changelog: [], vetted: ['docs/a.md is stale'] })).toEqual({
      lines: ['pass  changelog', 'FAIL  vetted', '      docs/a.md is stale'],
      failed: true,
    });
    expect(summarize({ links: ['x.md: dead link'], vetted: [] }).failed).toBe(true);
    expect(summarize({ links: [], vetted: [] }).failed).toBe(false);
  });

  it('REQ-577: a base it cannot read fails the vetted check instead of crashing it', () => {
    const root = gitRepo();
    commit(root, { 'docs/x.md': '<!-- doc: vetted 2026-12-01 -->\nchanged\n' });
    const vetted = checkVetted(root, 'no-such-ref');
    expect(vetted).toEqual([
      "can't diff against no-such-ref (128), so no vetted date was compared",
    ]);
    expect(summarize({ vetted }).failed).toBe(true);
  });

  it('REQ-577: [Unreleased] runs to the next release heading, or the end of the file', () => {
    expect(unreleased('## [Unreleased]\n- a\n## [1.0.0]\n- b\n')).toBe('- a\n');
    expect(unreleased('## [Unreleased]\n- a\n')).toBe('- a\n');
  });
});

describe('internal links', () => {
  it('REQ-577: a link to a missing file or a missing heading fails; URLs, code spans and fences are skipped', () => {
    const root = tree({
      'README.md': [
        '# Relay',
        '[ok](docs/a.md#two-words) [same](#relay) [web](https://example.com/x.md)',
        '[gone](docs/gone.md) [bad anchor](docs/a.md#nope)',
        '`[code](docs/nope.md)`',
        '```',
        '[fenced](docs/nope.md)',
        '```',
      ].join('\n'),
      'docs/a.md': '## Two `words`\n[up](../README.md#relay)\n',
    });
    expect(checkLinks(root, ['README.md', 'docs/a.md'])).toEqual([
      'README.md:3: docs/gone.md does not exist',
      'README.md:3: docs/a.md has no heading #nope',
    ]);
  });

  it('REQ-577: a resolved link is reported repo-relative with / on every platform', () => {
    const root = tree({
      'docs/a.md': '# A\n',
      'docs/guides/b.md': '[ok](../a.md#a) [bad](../a.md#nope) [up](./../../docs/a.md#nope)\n',
    });
    expect(checkLinks(root, ['docs/guides/b.md'])).toEqual([
      'docs/guides/b.md:1: docs/a.md has no heading #nope',
      'docs/guides/b.md:1: docs/a.md has no heading #nope',
    ]);
  });

  it('REQ-577: anchors follow GitHub: lower case, punctuation dropped, repeats numbered', () => {
    expect([...anchorsOf('## 1.3 Directory trees\n## A, b\n## A, b\n<a id="x"></a>\n')]).toEqual([
      '13-directory-trees',
      'a-b',
      'a-b-1',
      'x',
    ]);
  });
});

describe('README known limitations', () => {
  const trace = [
    row('REQ-268', 't', 'none', 'done'),
    row('REQ-234', 't', 'none', 'not built'),
  ].join('\n');
  const readme = (bullets: string[]) =>
    `# R\n\n## Known limitations\n\n${bullets.join('\n')}\n\n## Glossary\n`;

  it('REQ-577: each bullet carries its v2 outcome and REQs, as the plan lists them', () => {
    expect(
      checkLimitations(
        readme([
          '- No SSRF controls. <!-- v2: Closed; REQ-268; updated -->',
          '- Limits not enforced. <!-- v2: Closed; REQ-202, REQ-234 -->',
          '- By design. <!-- v2: Stays (by design); REQ-268 -->',
          '- Untagged.',
          '- Odd. <!-- v2: Gone; REQ-234 -->',
        ]),
        trace,
      ),
    ).toEqual([
      'README known limitation 4 (Untagged....): no <!-- v2: <outcome>; REQ-... --> tag',
      "README known limitation 5 (Odd. <!-- v2: Gone; REQ-234 -->...): outcome 'Gone' is not one of Closed, Closed for showcases, Reduced, Reduced (gateway path), Stays (by design)",
    ]);
  });

  it('REQ-577: once every REQ a limitation names is done, the bullet has to be revised and marked updated', () => {
    expect(
      checkLimitations(readme(['- No SSRF controls. <!-- v2: Closed; REQ-268 -->']), trace),
    ).toEqual([
      "README known limitation 1 (No SSRF controls. <!-- v2: Closed; REQ-268 -->...): REQ-268 are done; revise the bullet for the production profile and mark the tag '; updated'",
    ]);
    expect(checkLimitations('# R\n', trace)).toEqual([
      'README: no Known limitations section with bullets',
    ]);
  });
});
