// Lists Must Have REQ ids in specs/ that no test names. With --strict it exits 1 when any are missing; without it, it only reports.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const spec = readFileSync('specs/requirements.md', 'utf8');
const mustHave = [...spec.matchAll(/^### (REQ-\d{3}) .*\(M\b/gm)].map((m) => m[1]);

const testFiles = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(test|spec)\.[cm]?[tj]sx?$/.test(name)) testFiles.push(p);
  }
};
for (const root of ['apps', 'packages', 'test']) {
  try {
    walk(root);
  } catch {
    /* root may not exist yet */
  }
}

const covered = new Set();
for (const f of testFiles) {
  for (const m of readFileSync(f, 'utf8').matchAll(/REQ-\d{3}/g)) covered.add(m[0]);
}

const missing = mustHave.filter((id) => !covered.has(id));
console.log(`Must Have: ${mustHave.length}, covered: ${mustHave.length - missing.length}`);
if (missing.length) {
  console.log(`No test yet: ${missing.join(', ')}`);
  if (process.argv.includes('--strict')) process.exit(1);
}
