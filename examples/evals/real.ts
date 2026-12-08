import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runReal } from './real-run.js';

// `pnpm eval:real [--candidate] [--only nl,routing] [--out-dir <dir>]` (D-1780). Exit 0 every step
// passed or skipped without a key, 1 a step failed, 2 usage.

const root = fileURLToPath(new URL('../../', import.meta.url));

const result = await runReal(process.argv.slice(2), {
  root,
  env: process.env,
  run: (step) =>
    new Promise((done) => {
      process.stderr.write(`eval:real: running ${step.name}\n`);
      // Child output goes to stderr, so stdout stays this command's summary.
      const child = spawn(process.execPath, [...step.args], {
        cwd: root,
        env: step.env,
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      child.on('error', () => {
        done(127);
      });
      child.on('close', (code) => {
        done(code ?? 1);
      });
    }),
  readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  writeFile: (path, text) => {
    writeFileSync(path, text);
  },
  makeDir: (path) => {
    mkdirSync(path, { recursive: true });
  },
  tempDir: () => mkdtempSync(join(tmpdir(), 'relay-eval-real-')),
  git: (args) =>
    execFileSync('git', [...args], { cwd: root, encoding: 'utf8', timeout: 10_000 }).trim(),
  now: () => new Date(),
});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.code);
