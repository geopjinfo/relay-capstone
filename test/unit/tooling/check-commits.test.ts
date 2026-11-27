import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = [
  'check-commits.sh',
  'hygiene-check.sh',
  'commit-msg-check.sh',
  'commit-allowlist.txt',
];
const scriptsDir = fileURLToPath(new URL('../../../scripts/', import.meta.url));
// Built at runtime so this file doesn't trip the content scan it's testing.
const TRAILER = ['Co', 'Authored', 'By: Someone <x@example.com>'].join('-');

let repo: string;
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });
function commit(path: string, message: string): void {
  writeFileSync(join(repo, path), `${path}\n`);
  git('add', '-f', path);
  git('commit', '-q', '--no-verify', '-m', message);
}
function check(mode: string): { status: number | null; out: string } {
  const r = spawnSync('bash', ['scripts/check-commits.sh', mode, 'base'], {
    cwd: repo,
    encoding: 'utf8',
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'relay-commits-'));
  git('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'scripts'));
  for (const s of SCRIPTS) cpSync(join(scriptsDir, s), join(repo, 'scripts', s));
  git('add', 'scripts');
  git('commit', '-q', '--no-verify', '-m', 'Add scripts');
  git('branch', 'base');
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

// D-041: GitHub CI and pnpm ci:local share this script, so they check commits the same way.
describe('check-commits.sh', () => {
  it('passes clean commits in both modes', () => {
    commit('README.md', 'Add readme');
    expect(check('hygiene').status).toBe(0);
    expect(check('messages').status).toBe(0);
  });

  it('fails hygiene when an earlier commit added a blocked file', () => {
    commit('debug.log', 'Add a log');
    git('rm', '-q', 'debug.log');
    git('commit', '-q', '--no-verify', '-m', 'Remove the log');
    const r = check('hygiene');
    expect(r.status).toBe(1);
    expect(r.out).toContain('Add a log');
  });

  it('fails messages on a co-author trailer', () => {
    commit('README.md', `Add readme\n\n${TRAILER}`);
    const r = check('messages');
    expect(r.status).toBe(1);
    expect(r.out).toContain('Add readme');
  });

  it('rejects an unknown base', () => {
    const r = spawnSync('bash', ['scripts/check-commits.sh', 'messages', 'nope'], { cwd: repo });
    expect(r.status).toBe(2);
  });
});
