// The single-mode pin (REQ-702): every test id the whole suite collected when v3 started, as
// "<file> > <full name>". v3 runs single mode as multi with one org, so the v2 tests are the proof
// that single mode still behaves as before; one that disappears or is renamed fails ci:local.
// Usage: node scripts/single-mode-ids.mjs           print the current set
//        node scripts/single-mode-ids.mjs --write   add the current set to the pin file
// The pin only grows: --write keeps every pinned id, so dropping one is a hand edit in review.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { testId } from './graded-ids.mjs';

export const SINGLE_PIN_FILE = 'test/single-mode-test-ids.txt';

export function currentSuiteIds(root = process.cwd()) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-suite-ids-'));
  try {
    const out = join(dir, 'list.json');
    const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
    execFileSync(process.execPath, [vitest, 'list', `--json=${out}`], {
      cwd: root,
      // A developer's shell may export multi; the pin is taken and checked in single mode.
      env: { ...process.env, RELAY_TENANCY: 'single' },
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 180_000,
    });
    const tests = JSON.parse(readFileSync(out, 'utf8'));
    return [...new Set(tests.map((t) => testId(root, t.file, t.name)))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function singlePinnedIds(root = process.cwd()) {
  const path = join(root, SINGLE_PIN_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('#'));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const current = currentSuiteIds();
  if (process.argv.includes('--write')) {
    const all = [...new Set([...singlePinnedIds(), ...current])].sort();
    const header =
      '# Single-mode test ids (REQ-702): the suite at the start of v3. Every line must still be collected.\n' +
      '# Regenerate with `node scripts/single-mode-ids.mjs --write`; it only adds lines.\n';
    writeFileSync(SINGLE_PIN_FILE, header + all.join('\n') + '\n');
    console.log(`${SINGLE_PIN_FILE}: ${all.length} ids`);
  } else {
    console.log(current.join('\n'));
  }
}
