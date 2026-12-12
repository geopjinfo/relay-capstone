// The pinned graded test-id set (REQ-204): every test `pnpm test:graded` collects, as
// "<file> > <full name>", read statically with `vitest list` (it.each titles stay templates).
// Usage: node scripts/graded-ids.mjs           print the current set
//        node scripts/graded-ids.mjs --write   add the current set to test/graded-test-ids.txt
// The pin only grows: --write keeps every pinned id, so dropping one is a hand edit in review.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PIN_FILE = 'test/graded-test-ids.txt';

// "<file> > <name>" with the file posix and relative to root on every OS, so a pin taken on Linux
// matches a Windows checkout, where vitest reports E:/... and the root reads E:\... .
export function testId(root, file, name) {
  const path = /^[A-Za-z]:|^\\\\/.test(root) ? win32 : posix;
  const rel = path.relative(root, file).split(path.sep).join('/');
  if (rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error(`test file ${file} is outside the root ${root}`);
  }
  return `${rel} > ${name}`;
}

export function currentGradedIds(root = process.cwd()) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-graded-ids-'));
  try {
    const out = join(dir, 'list.json');
    const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
    execFileSync(process.execPath, [vitest, 'list', '--mode', 'graded', `--json=${out}`], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 120_000,
    });
    const tests = JSON.parse(readFileSync(out, 'utf8'));
    return [...new Set(tests.map((t) => testId(root, t.file, t.name)))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function pinnedIds(root = process.cwd()) {
  const path = join(root, PIN_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('#'));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const current = currentGradedIds();
  if (process.argv.includes('--write')) {
    const all = [...new Set([...pinnedIds(), ...current])].sort();
    const header =
      '# Graded test ids (REQ-204). Every line must still be collected by `pnpm test:graded`.\n' +
      '# Regenerate with `node scripts/graded-ids.mjs --write`; it only adds lines.\n';
    writeFileSync(PIN_FILE, header + all.join('\n') + '\n');
    console.log(`${PIN_FILE}: ${all.length} ids`);
  } else {
    console.log(current.join('\n'));
  }
}
