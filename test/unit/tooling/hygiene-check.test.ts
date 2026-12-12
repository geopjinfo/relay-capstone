import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = ['hygiene-check.sh', 'commit-msg-check.sh', 'commit-allowlist.txt'];
const scriptsDir = fileURLToPath(new URL('../../../scripts/', import.meta.url));
const HEADER = '<!-- doc: vetted 2026-11-28 -->\n# Doc\n';
// Built at runtime so this file doesn't trip the content scan it's testing.
const SESSION = ['session', 'A'.repeat(16)].join('_');
const TRAILER = ['Co', 'Authored', 'By: Someone <x@example.com>'].join('-');

let repo: string;
let rules: string;
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });
function stage(path: string, content = `${path}\n`): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
  git('add', '-f', path);
}
function hygiene(
  env: Record<string, string> = {},
  args: string[] = [],
): { status: number | null; out: string } {
  const r = spawnSync('bash', ['scripts/hygiene-check.sh', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, RELAY_HYGIENE_LOCAL: join(repo, 'no-rules'), ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}
function message(text: string, env: Record<string, string> = {}): number | null {
  const file = join(repo, 'msg.txt');
  writeFileSync(file, text);
  return spawnSync('bash', ['scripts/commit-msg-check.sh', file], {
    cwd: repo,
    env: { ...process.env, RELAY_HYGIENE_LOCAL: join(repo, 'no-rules'), ...env },
  }).status;
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'relay-hygiene-'));
  git('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'scripts'));
  for (const s of SCRIPTS) cpSync(join(scriptsDir, s), join(repo, 'scripts', s));
  git('add', 'scripts');
  git('commit', '-q', '--no-verify', '-m', 'Add scripts');
  rules = join(repo, 'rules.txt');
  writeFileSync(rules, 'path (^|/)acme\\.toml$\ntext \\bacmebot\\b\nmsg \\bacmebot\\b\n');
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

// D-260: generic rules in the repo, tool names in an untracked local rules file.
describe('hygiene-check.sh generic rules', () => {
  it('passes product files, known dotfiles and READMEs in code folders', () => {
    stage('apps/api/src/index.ts');
    stage('apps/api/.gitkeep');
    stage('apps/api/README.md', HEADER);
    const r = hygiene();
    expect(r.out).toContain('hygiene check passed');
    expect(r.status).toBe(0);
  });

  it.each([
    'apps/api/.toolrc/config.json',
    'packages/engine/.local.json',
    'apps/console/.vscode/settings.json',
    'examples/support-triage/NOTES.md',
    'test/e2e/LOCAL.local.md',
    'scripts/review-instructions.md',
    'apps/api/prompts/system.txt',
  ])('blocks %s', (path) => {
    stage(path, path.endsWith('.md') ? HEADER : `${path}\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain(`blocked path: ${path}`);
  });

  it('blocks session links and co-author trailers in content', () => {
    stage('apps/api/src/a.ts', `// ${SESSION}\n`);
    stage('apps/api/src/b.ts', `// ${TRAILER}\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain('process trace in: apps/api/src/a.ts');
    expect(r.out).toContain('process trace in: apps/api/src/b.ts');
  });

  it.each([
    ['<'.repeat(7) + ' HEAD', 2],
    ['='.repeat(7), 3],
    ['>'.repeat(7) + ' origin/main', 2],
    ['>'.repeat(7), 4],
  ])('blocks a left-over conflict marker line %s', (marker, line) => {
    const before = ['# Changelog', 'a', 'b'].slice(0, line - 1).join('\n');
    stage('CHANGELOG.md', `${HEADER}${before}\n${marker}\n- entry\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain(`conflict marker in: CHANGELOG.md (line ${String(line + 2)})`);
  });

  it('passes marker-like text that is not a whole marker line', () => {
    stage(
      'apps/api/src/a.ts',
      `const sep = '${'='.repeat(7)}';\n// ${'<'.repeat(7)}HEAD\n${'='.repeat(8)}\n`,
    );
    const r = hygiene();
    expect(r.out).toContain('hygiene check passed');
    expect(r.status).toBe(0);
  });
});

describe('hygiene-check.sh local rules', () => {
  it('applies path and text rules from the local file', () => {
    stage('apps/api/acme.toml');
    stage('apps/api/src/c.ts', '// written with acmebot\n');
    const r = hygiene({ RELAY_HYGIENE_LOCAL: rules });
    expect(r.status).toBe(1);
    expect(r.out).toContain('blocked path: apps/api/acme.toml (local rule)');
    expect(r.out).toContain('local rule match in: apps/api/src/c.ts');
  });

  it('applies text rules to the hook scripts too', () => {
    writeFileSync(join(repo, 'scripts/commit-msg-check.sh'), '# acmebot\n');
    git('add', 'scripts/commit-msg-check.sh');
    expect(hygiene({ RELAY_HYGIENE_LOCAL: rules }).status).toBe(1);
  });

  it('passes the same files when no local file is installed', () => {
    stage('apps/api/acme.toml');
    stage('apps/api/src/c.ts', '// written with acmebot\n');
    expect(hygiene().status).toBe(0);
  });

  it('reads the default location under the git dir', () => {
    cpSync(rules, join(repo, '.git/info/hygiene-local'));
    stage('apps/api/acme.toml');
    const r = spawnSync('bash', ['scripts/hygiene-check.sh'], { cwd: repo, encoding: 'utf8' });
    expect(r.status).toBe(1);
  });
});

describe('hygiene-check.sh --all', () => {
  it('REQ-702: reports a secret near the end of a large file among many small ones', () => {
    for (let i = 0; i < 300; i++) {
      stage(`apps/api/src/f${String(i)}.ts`, `export const n = ${String(i)};\n`);
    }
    const line = 'const filler = "lorem ipsum dolor sit amet";\n';
    const filler = line.repeat(Math.ceil((200 * 1024) / line.length));
    stage('apps/api/src/big.ts', `${filler}const k = "sk-${'a'.repeat(24)}";\n`);
    git('commit', '-q', '--no-verify', '-m', 'Add files');
    const r = hygiene({}, ['--all']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('possible secret in: apps/api/src/big.ts');
    expect(r.out).not.toContain('possible secret in: apps/api/src/f1.ts');
  });

  it('REQ-702: reports a doc whose header is on line 6', () => {
    stage('apps/api/README.md', 'a\nb\nc\nd\ne\n<!-- doc: vetted 2026-11-28 -->\n');
    stage('apps/api/src/README.md', HEADER);
    git('commit', '-q', '--no-verify', '-m', 'Add docs');
    const r = hygiene({}, ['--all']);
    expect(r.status).toBe(1);
    expect(r.out).toContain("doc without '<!-- doc: vetted YYYY-MM-DD -->' header: apps/api/README.md");
    expect(r.out).not.toContain('header: apps/api/src/README.md');
  });

  it('REQ-702: reports the first conflict marker line and a trace with its text', () => {
    stage('apps/api/src/m.ts', `a\n${'='.repeat(7)}\nb\n${'='.repeat(7)}\n`);
    stage('apps/api/src/t.ts', `x\n// ${SESSION}\n`);
    git('commit', '-q', '--no-verify', '-m', 'Add files');
    const r = hygiene({}, ['--all']);
    expect(r.out).toContain('conflict marker in: apps/api/src/m.ts (line 2)');
    expect(r.out).toContain(`process trace in: apps/api/src/t.ts (2:// ${SESSION})`);
  });
});

describe('commit-msg-check.sh', () => {
  it('passes a plain message', () => {
    expect(message('Fix double charge when the webhook retries\n')).toBe(0);
  });

  it('rejects trailers and session links without local rules', () => {
    expect(message(`Fix it\n\n${TRAILER}\n`)).toBe(1);
    expect(message(`Fix it\n\nhttps://example.com/${SESSION}\n`)).toBe(1);
  });

  it('rejects a local msg rule only when the file is installed', () => {
    expect(message('Fix it with acmebot\n')).toBe(0);
    expect(message('Fix it with acmebot\n', { RELAY_HYGIENE_LOCAL: rules })).toBe(1);
  });
});
