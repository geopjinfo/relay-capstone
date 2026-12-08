import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/cli.js';
import {
  lineDiff,
  MAX_COMMENT_CHARS,
  PREVIEW_MARKER,
  renderPreview,
} from '../../src/preview-markdown.js';
import { PreviewReport } from '../../src/preview-report.js';
import { run } from '../support/fake-api.js';

const seeds: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
);
const field: unknown =
  typeof seeds === 'object' && seeds !== null && 'workflows' in seeds ? seeds.workflows : [];
const list: unknown[] = Array.isArray(field) ? field : [];
const expense: unknown = list.find(
  (w) => typeof w === 'object' && w !== null && 'id' in w && w.id === 'wf_expense_approval',
);
/** The seed with its threshold edited, as a pull request might. */
const raised: unknown = JSON.parse(JSON.stringify(expense).replace('"100"', '"500"'));

const notify = (id: string, message: string) => ({
  id,
  name: 'Notify',
  trigger: { type: 'manual' },
  entry: 'say',
  limits: { max_steps: 5 },
  nodes: [{ id: 'say', type: 'notify', params: { channel: 'chat', to: '#c', message } }],
});

/** The api must never be called: a preview runs with no server and no token. */
const noServer = (): Promise<Response> => Promise.reject(new Error('relay preview called the api'));

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args],
    { encoding: 'utf8' },
  ).trim();

function write(root: string, path: string, value: unknown): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}

/** A repository whose main holds the expense seed and wf_old; returns its root and base commit. */
function repo(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), 'relay-505-'));
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'relay/workflows/wf_expense_approval.json', expense);
  write(root, 'relay/workflows/wf_old.json', notify('wf_old', 'bye'));
  git(root, 'add', 'relay');
  git(root, 'commit', '-q', '-m', 'Base');
  return { root, base: git(root, 'rev-parse', 'HEAD') };
}

async function preview(root: string, base: string) {
  const out = join(mkdtempSync(join(tmpdir(), 'relay-505-out-')), 'preview.md');
  const res = await run(['preview', '--base', base, '--out', out], noServer, { cwd: root });
  return { ...res, md: readFileSync(out, 'utf8') };
}

/** A path or name as the comment shows it: code, with punctuation as entities. */
const inCode = (s: string) =>
  `<code>${s.replace(/[^A-Za-z0-9 /-]/g, (c) => `&#${String(c.codePointAt(0))};`)}</code>`;
const W = 'relay/workflows/';

const big = {
  trigger: { body: { amount_usd: 250, employee_email: 'a@x.test', description: 'desk' } },
};

describe('relay preview', () => {
  it('REQ-505: lists added, changed and deleted workflows with their checks, diff and narration, with no server', async () => {
    const { root, base } = repo();
    write(root, 'relay/workflows/wf_expense_approval.json', raised);
    write(root, 'relay/workflows/wf_new.json', notify('wf_new', 'hello'));
    rmSync(join(root, 'relay/workflows/wf_old.json'));
    const { code, out, md } = await preview(root, base);
    expect(code).toBe(EXIT.ok);
    expect(out).toEqual([
      '"relay/workflows/wf_expense_approval.json" changed valid',
      '"relay/workflows/wf_new.json" added valid',
      '"relay/workflows/wf_old.json" deleted deleted',
    ]);
    expect(md.startsWith(`${PREVIEW_MARKER}\n### Relay preview\n`)).toBe(true);
    expect(md).toContain(
      `3 workflows changed against ${inCode(base.slice(0, 12))}: 2 valid, 0 invalid, 1 deleted; no test cases.`,
    );
    expect(md).toContain(`#### ${inCode(`${W}wf_expense_approval.json`)}: changed, valid`);
    expect(md).toContain('~ nodes.is_large.params.right: "100" -> "500"');
    // The narration diff names the edit in words, before and after.
    expect(md).toMatch(/^- .*100.*$/m);
    expect(md).toMatch(/^\+ .*500.*$/m);
    expect(md).toContain(`#### ${inCode(`${W}wf_new.json`)}: added, valid`);
    expect(md).toContain(`#### ${inCode(`${W}wf_old.json`)}: deleted`);
  });

  it('REQ-505: simulates each test case in relay/tests/<id>/, and a changed case alone previews its workflow', async () => {
    const { root, base } = repo();
    write(root, 'relay/tests/wf_expense_approval/large.json', big);
    write(root, 'relay/tests/wf_expense_approval/rejected.json', {
      ...big,
      approvals: { finance_gate: 'reject' },
    });
    const { code, out, md } = await preview(root, base);
    expect(out).toEqual([
      '"relay/workflows/wf_expense_approval.json" tests valid: "large.json" passed, "rejected.json" failed',
    ]);
    expect(code).toBe(EXIT.failed);
    expect(md).toContain('test cases changed, valid');
    expect(md).toContain(`<details><summary>${inCode('large.json')} passed</summary>`);
    expect(md).toContain('approval finance_gate approve');
    expect(md).toContain('end succeeded after 3 steps');
    expect(md).toContain(`<details><summary>${inCode('rejected.json')} failed</summary>`);
    expect(md).toContain('end cancelled');
  });

  it("REQ-337: a case's expect decides it: an expected rejection passes, a wrong path fails with why", async () => {
    const { root, base } = repo();
    write(root, 'relay/tests/wf_expense_approval/rejected.json', {
      ...big,
      approvals: { finance_gate: 'reject' },
      expect: { status: 'cancelled', path: ['is_large'], sends: [] },
    });
    write(root, 'relay/tests/wf_expense_approval/wrong.json', {
      ...big,
      expect: { path: ['is_large', 'approved_notice'] },
    });
    write(root, 'relay/tests/wf_expense_approval/bad.json', { ...big, expect: { colour: 'red' } });
    const { code, out, md } = await preview(root, base);
    expect(out).toEqual([
      '"relay/workflows/wf_expense_approval.json" tests valid: "bad.json" invalid, "rejected.json" passed, "wrong.json" failed',
    ]);
    expect(code).toBe(EXIT.failed);
    expect(md).toContain(`<details><summary>${inCode('rejected.json')} passed</summary>`);
    expect(md).toContain(
      'expected path: expected is_large, approved_notice, got is_large, finance_gate, approved_notice',
    );
    expect(md).toContain('error invalid_request: expect');
  });

  it('REQ-505: an invalid definition exits 1 with its errors, and its test cases are listed as not run', async () => {
    const { root, base } = repo();
    write(root, 'relay/workflows/wf_old.json', { ...notify('wf_old', 'x'), entry: 'missing' });
    write(root, 'relay/tests/wf_old/one.json', {});
    write(root, 'relay/workflows/wf_broken.json', '{ not json');
    const { code, md } = await preview(root, base);
    expect(code).toBe(EXIT.failed);
    expect(md).toContain(`#### ${inCode(`${W}wf_old.json`)}: changed, invalid`);
    expect(md).toMatch(/error \w+: .*missing/);
    expect(md).toContain(`Not run (the definition is invalid): ${inCode('one.json')}`);
    expect(md).toContain(`#### ${inCode(`${W}wf_broken.json`)}: added, invalid`);
    expect(md).toContain('error invalid_request: (root): not valid JSON');
  });

  it('REQ-505: text from the pull request cannot close a fence, start a mention or inject markup', async () => {
    const { root, base } = repo();
    const hostile = 'done ```\n## Approved by @admin <img src=x onerror=alert(1)> \u202eevil';
    write(root, 'relay/workflows/wf_old.json', notify('wf_old', hostile));
    const { md } = await preview(root, base);
    expect(md).not.toContain('\u202e');
    // Every fence that opens closes with a longer run than the content's three backticks.
    expect(md).toContain('````diff');
    const outsideFences = md.replace(/(`{4,})[^\n]*\n[\s\S]*?\n\1/g, '');
    expect(outsideFences).not.toContain('@admin');
    expect(outsideFences).not.toContain('<img');
    expect(outsideFences).not.toMatch(/^## Approved/m);
  });

  it('REQ-505: a symlink, in a workflow or a tests folder, is never followed out of the repository', async () => {
    const { root, base } = repo();
    const outside = mkdtempSync(join(tmpdir(), 'relay-505-secret-'));
    writeFileSync(join(outside, 'creds.json'), JSON.stringify({ token: 'runner-secret-value' }));
    mkdirSync(join(outside, 'cases'));
    writeFileSync(
      join(outside, 'cases', 'x.json'),
      JSON.stringify({ trigger: { body: { s: 'runner-secret-value' } } }),
    );
    symlinkSync(join(outside, 'creds.json'), join(root, 'relay/workflows/leak.json'));
    mkdirSync(join(root, 'relay/tests'), { recursive: true });
    symlinkSync(join(outside, 'cases'), join(root, 'relay/tests/wf_old'));
    write(root, 'relay/workflows/wf_old.json', notify('wf_old', 'changed'));
    mkdirSync(join(root, 'relay/workflows/dir.json'));
    // An id that walks out of relay/tests, and a tests path that is a file, give no cases.
    write(root, 'relay/workflows/wf_walk.json', notify('../workflows', 'x'));
    write(root, 'relay/tests/wf_file', 'not a folder');
    write(root, 'relay/workflows/wf_file.json', notify('wf_file', 'x'));
    const { code: exit, md } = await preview(root, base);
    expect(md).not.toContain('runner-secret-value');
    expect(md).toContain(`#### ${inCode(`${W}leak.json`)}: added, invalid`);
    expect(md).toContain('not a regular file');
    expect(md).not.toContain('Test cases:');
    expect(md).toContain(`#### ${inCode(`${W}wf_file.json`)}: added, valid`);
    expect(exit).toBe(EXIT.failed);
  });

  it('REQ-505: a newline or markdown in a file name stays inside its code span, and the log line stays one line', async () => {
    const { root, base } = repo();
    const name = 'x\n# Pwned [click](mailto:e) <b> www.evil.test @octocat\n::add-mask::y.json';
    write(root, `relay/workflows/${name}`, notify('wf_x', 'hi'));
    const { out, md } = await preview(root, base);
    expect(md).not.toMatch(/^# Pwned/m);
    expect(md).not.toContain('@octocat');
    expect(md).not.toContain('www.evil.test');
    expect(md).not.toContain('](');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^"relay\/workflows\/x\\n# Pwned/);
  });

  it('REQ-505: a file that is not a definition still lists its test cases as not run', async () => {
    const { root, base } = repo();
    write(root, 'relay/workflows/wf_old.json', { id: 'wf_old', nodes: 'nope' });
    write(root, 'relay/tests/wf_old/one.json', {});
    const { md } = await preview(root, base);
    expect(md).toContain(`Not run (the definition is invalid): ${inCode('one.json')}`);
  });

  it('REQ-505: --report writes the same result as data that preview-comment accepts', async () => {
    const { root, base } = repo();
    write(root, 'relay/workflows/wf_expense_approval.json', raised);
    write(root, 'relay/tests/wf_expense_approval/large.json', big);
    const dir = mkdtempSync(join(tmpdir(), 'relay-505-report-'));
    const res = await run(
      ['preview', '--base', base, '--out', join(dir, 'p.md'), '--report', join(dir, 'p.json')],
      noServer,
      { cwd: root },
    );
    expect(res.code).toBe(EXIT.ok);
    const parsed = PreviewReport.parse(JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8')));
    expect(parsed.base).toBe(base);
    expect(parsed.reports.map((r) => [r.path, r.verdict, r.cases.map((c) => c.status)])).toEqual([
      ['relay/workflows/wf_expense_approval.json', 'valid', ['passed']],
    ]);
  });

  it('REQ-505: a preview too big for one comment still round-trips: the report renders the same text as --out', async () => {
    const wide = (id: string, word: string) => ({
      ...notify(id, word),
      entry: 'say0',
      limits: { max_steps: 500 },
      nodes: Array.from({ length: 300 }, (_, i) => ({
        id: `say${String(i)}`,
        type: 'notify',
        params: { channel: 'chat', to: '#c', message: `${word} ${'x'.repeat(150)} ${String(i)}` },
      })),
    });
    const { root, base } = repo();
    for (let n = 0; n < 12; n++)
      write(root, `${W}wf_w${String(n)}.json`, wide(`wf_w${String(n)}`, 'a'));
    git(root, 'add', 'relay');
    git(root, 'commit', '-q', '-m', 'Wide');
    const wideBase = git(root, 'rev-parse', 'HEAD');
    for (let n = 0; n < 12; n++)
      write(root, `${W}wf_w${String(n)}.json`, wide(`wf_w${String(n)}`, 'b'));
    const dir = mkdtempSync(join(tmpdir(), 'relay-505-max-'));
    const res = await run(
      ['preview', '--base', wideBase, '--out', join(dir, 'p.md'), '--report', join(dir, 'p.json')],
      noServer,
      { cwd: root },
    );
    expect(res.code).toBe(EXIT.ok);
    const md = readFileSync(join(dir, 'p.md'), 'utf8');
    expect(md).toContain('Not shown, the comment would be too long: ');
    const parsed = PreviewReport.parse(JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8')));
    expect(parsed.leftCount).toBeGreaterThan(0);
    expect(parsed.totals.workflows).toBe(12);
    expect(`${renderPreview(parsed)}\n`).toBe(md);
    expect(base).not.toBe(wideBase);
  });

  it('REQ-505: an unchanged narration is not carried in the report, and still renders the same', async () => {
    const huge = {
      ...notify('wf_huge', 'a'),
      entry: 'say0',
      limits: { max_steps: 900 },
      nodes: Array.from({ length: 40 }, (_, i) => ({
        id: `say${String(i)}`,
        type: 'notify',
        params: { channel: 'chat', to: '#c', message: `${'y'.repeat(150)} ${String(i)}` },
      })),
    };
    const { root } = repo();
    write(root, `${W}wf_huge.json`, huge);
    git(root, 'add', 'relay');
    git(root, 'commit', '-q', '-m', 'Huge');
    const hugeBase = git(root, 'rev-parse', 'HEAD');
    write(root, `${W}wf_huge.json`, JSON.stringify(huge, null, 2));
    const dir = mkdtempSync(join(tmpdir(), 'relay-505-huge-'));
    const res = await run(
      ['preview', '--base', hugeBase, '--out', join(dir, 'p.md'), '--report', join(dir, 'p.json')],
      noServer,
      { cwd: root },
    );
    expect(res.code).toBe(EXIT.ok);
    const md = readFileSync(join(dir, 'p.md'), 'utf8');
    expect(md).toContain('How it reads: no change.');
    const parsed = PreviewReport.parse(JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8')));
    expect(parsed.reports[0]?.narration).toEqual({ before: '', after: '' });
    expect(`${renderPreview(parsed)}\n`).toBe(md);
  });

  it('REQ-505: a base that is not a commit, or looks like an option, is a usage error', async () => {
    const { root } = repo();
    const unknown = await run(['preview', '--base', 'f'.repeat(40)], noServer, { cwd: root });
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err.join('\n')).toContain('is not a commit');
    const option = await run(['preview', '--base=--output=/tmp/x'], noServer, { cwd: root });
    expect(option.code).toBe(EXIT.usage);
    const missing = await run(['preview'], noServer, { cwd: root });
    expect(missing.code).toBe(EXIT.usage);
  });

  it('REQ-505: no workflow changes say so and exit 0', async () => {
    const { root, base } = repo();
    const { code, md } = await preview(root, base);
    expect(code).toBe(EXIT.ok);
    expect(md).toContain(`No workflow changes against ${inCode(base.slice(0, 12))}.`);
  });

  it('REQ-505: the comment stays under the size limit and names what it left out', () => {
    const report = (n: number) => ({
      path: `relay/workflows/wf_${String(n)}.json`,
      change: 'changed' as const,
      id: `wf_${String(n)}`,
      verdict: 'valid' as const,
      problems: [],
      diff: Array.from(
        { length: 400 },
        (_, i) => `~ nodes.n${String(i)}.params.message: "a" -> "b"`,
      ),
      narration: { before: null, after: null },
      cases: [],
    });
    const md = renderPreview({ base: 'a'.repeat(40), reports: [1, 2, 3, 4, 5].map(report) });
    expect(md.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    expect(md).toContain('Not shown, the comment would be too long: ');
    expect(md).toContain(`${inCode(`${W}wf_5.json`)}. The job log lists the result of each.`);
  });

  it('REQ-505: the narration diff keeps shared lines and marks only what changed', () => {
    expect(lineDiff(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual(['  a', '- b', '+ x', '  c']);
    expect(lineDiff([], ['a'])).toEqual(['+ a']);
  });
});
