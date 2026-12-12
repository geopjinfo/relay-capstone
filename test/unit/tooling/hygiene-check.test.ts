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

  // Built at runtime so this file holds no matching phrase.
  const MODEL_PHRASE = ['as an', 'AI language', 'model'].join(' ');
  it('REQ-021: passes "as an AI step" in product text and blocks the assistant-model phrase', () => {
    stage('apps/api/src/step.ts', '// so both agree on what counts as an AI step\n');
    expect(hygiene().status).toBe(0);
    stage('apps/api/src/reply.ts', `// ${MODEL_PHRASE}, I cannot\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain('process trace in: apps/api/src/reply.ts');
  });

  // Built at runtime so this file holds no key-shaped string.
  const SK = ['sk', 'proj', 'a1B2'.repeat(6)].join('-');

  it('REQ-021: passes product prose that says "as an AI step" but blocks the stock phrase', () => {
    // Joined at runtime so this file doesn't carry the phrase it tests.
    const phrase = ['As an', 'AI language model'].join(' ');
    stage('apps/api/src/c.ts', '// the walk counts it as an AI step\n');
    expect(hygiene().status).toBe(0);
    stage('apps/api/src/d.ts', `// ${phrase}, I can't\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain('process trace in: apps/api/src/d.ts');
    expect(r.out).not.toContain('apps/api/src/c.ts');
  });

  it('REQ-021: blocks the comma form of the disclaimer inside a comment', () => {
    stage('apps/api/src/e.ts', `// ${['As an', 'AI,'].join(' ')} I can't verify this\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain('process trace in: apps/api/src/e.ts');
  });

  it('REQ-021: staged mode scans past the first batch of 200 files', () => {
    for (let i = 0; i < 205; i++)
      stage(`apps/api/src/many/f${String(i)}.ts`, `export const n${String(i)} = ${String(i)};\n`);
    stage('apps/api/src/many/z-last.ts', `const k = '${SK}';\n`);
    const r = hygiene();
    expect(r.status).toBe(1);
    expect(r.out).toContain('possible secret in: apps/api/src/many/z-last.ts');
  });

  it('REQ-021: an unreadable rev stops the check instead of passing', () => {
    const r = hygiene({}, ['--commit', 'not-a-rev']);
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain('hygiene check passed');
  });

  it.each([`${SK}\n`, `OPENAI_API_KEY=${SK}\n`, `const key = '${SK}';\n`])(
    'REQ-021: reports a real-shaped sk- key (%#)',
    (content) => {
      stage('apps/api/src/key.ts', content);
      const r = hygiene();
      expect(r.status).toBe(1);
      expect(r.out).toContain('possible secret in: apps/api/src/key.ts');
    },
  );

  it('REQ-021: passes a header name with sk- inside a word', () => {
    stage(
      'apps/api/src/zendesk.ts',
      "const h = ['X-Zendesk-Webhook-Signature', 'X-Zendesk-Webhook-Signature-Timestamp'];\n",
    );
    const r = hygiene();
    expect(r.out).toContain('hygiene check passed');
    expect(r.status).toBe(0);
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

// Files past the 64 KiB pipe buffer were skipped before D-2950; these hold the scan to every byte.
describe('hygiene-check.sh large files', () => {
  const big = (tail: string): string =>
    `${'export const filler = 1;\n'.repeat(Math.ceil((72 * 1024) / 24))}${tail}`;
  const run = (): { status: number | null; out: string; error: Error | undefined } => {
    const r = spawnSync('bash', ['scripts/hygiene-check.sh'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, RELAY_HYGIENE_LOCAL: join(repo, 'no-rules') },
    });
    return { status: r.status, out: r.stdout + r.stderr, error: r.error };
  };

  it('REQ-021: passes a clean staged file over 70 KiB without hanging', () => {
    stage('apps/console/src/big.tsx', big(''));
    const r = run();
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('hygiene check passed');
    expect(r.status).toBe(0);
  });

  it('REQ-021: reports a secret-shaped string past the 64 KiB mark', () => {
    stage('apps/console/src/big.tsx', big(`const k = '${['AKIA', 'A'.repeat(16)].join('')}';\n`));
    const r = run();
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('possible secret in: apps/console/src/big.tsx');
    expect(r.status).toBe(1);
  });

  it('REQ-021: still scans a file large enough that git show is cut off by the binary probe', () => {
    const filler = 'export const filler = 1;\n'.repeat(Math.ceil((300 * 1024) / 24));
    stage('apps/console/src/big.tsx', `${filler}// ${SESSION}\n`);
    const r = run();
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('process trace in: apps/console/src/big.tsx');
    expect(r.status).toBe(1);
  });

  it('REQ-021: reports a conflict marker past the 64 KiB mark with its line', () => {
    const content = big(`${'='.repeat(7)}\n`);
    stage('apps/console/src/big.tsx', content);
    const r = run();
    expect(r.error).toBeUndefined();
    expect(r.out).toContain(
      `conflict marker in: apps/console/src/big.tsx (line ${String(content.split('\n').length - 1)})`,
    );
    expect(r.status).toBe(1);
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

  // George's choice in D-2950: local text rules guard the lines a commit adds.
  const commitFile = (path: string, content: string): void => {
    stage(path, content);
    git('commit', '-q', '-m', `Add ${path}`);
  };
  const runMode = (...args: string[]): { status: number | null; out: string } => {
    const r = spawnSync('bash', ['scripts/hygiene-check.sh', ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, RELAY_HYGIENE_LOCAL: rules },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };

  it('REQ-021: blocks a text rule match on a line added to an existing file, with its line', () => {
    commitFile('apps/api/src/c.ts', 'one\ntwo\n');
    stage('apps/api/src/c.ts', 'one\n// written with acmebot\ntwo\n');
    const r = hygiene({ RELAY_HYGIENE_LOCAL: rules });
    expect(r.status).toBe(1);
    expect(r.out).toContain('local rule match in: apps/api/src/c.ts (2:// written with acmebot)');
  });

  it('REQ-021: passes an old unchanged line with a text rule match when other lines change', () => {
    commitFile('apps/api/src/c.ts', '// written with acmebot\none\n');
    stage('apps/api/src/c.ts', '// written with acmebot\none\ntwo\n');
    const r = hygiene({ RELAY_HYGIENE_LOCAL: rules });
    expect(r.out).toContain('hygiene check passed');
    expect(r.status).toBe(0);
  });

  it('REQ-021: --commit applies text rules to the lines that commit adds only', () => {
    commitFile('apps/api/src/c.ts', '// written with acmebot\none\n');
    commitFile('apps/api/src/c.ts', '// written with acmebot\none\ntwo\n');
    expect(runMode('--commit', 'HEAD').status).toBe(0);
    commitFile('apps/api/src/c.ts', '// written with acmebot\none\ntwo\nacmebot again\n');
    const r = runMode('--commit', 'HEAD');
    expect(r.status).toBe(1);
    expect(r.out).toContain('local rule match in: apps/api/src/c.ts (4:acmebot again)');
  });

  it('REQ-021: --all skips text rules but keeps local path rules', () => {
    commitFile('apps/api/src/c.ts', '// written with acmebot\n');
    expect(runMode('--all').status).toBe(0);
    commitFile('apps/api/acme.toml', 'x\n');
    const r = runMode('--all');
    expect(r.status).toBe(1);
    expect(r.out).toContain('blocked path: apps/api/acme.toml (local rule)');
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
  it('REQ-021: reports a secret near the end of a large file among many small ones', () => {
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

  it('REQ-021: reports a doc whose header is on line 6', () => {
    stage('apps/api/README.md', 'a\nb\nc\nd\ne\n<!-- doc: vetted 2026-11-28 -->\n');
    stage('apps/api/src/README.md', HEADER);
    git('commit', '-q', '--no-verify', '-m', 'Add docs');
    const r = hygiene({}, ['--all']);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      "doc without '<!-- doc: vetted YYYY-MM-DD -->' header: apps/api/README.md",
    );
    expect(r.out).not.toContain('header: apps/api/src/README.md');
  });

  it('REQ-021: reports the first conflict marker line and a trace with its text', () => {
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
