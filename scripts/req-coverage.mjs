// Lists Must Have REQ ids in specs/ that no test names. With --strict it exits 1 when any are missing; without it, it only reports.
// Counts the graded Musts (M) and every v2 and v3 Must, except a Must whose traceability row is
// `manual`: those are docs or drills, proved by the evidence the row names, not by a test.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Must Have ids from the spec headings, minus the ones traceability marks manual. */
export function mustHaveIds(spec, traceability) {
  const manual = new Set(
    traceability
      .split('\n')
      .filter((l) => /^\| REQ-\d{3}[a-z]? \|/.test(l))
      .map((l) => l.split('|').map((c) => c.trim()))
      .filter((c) => c.at(-2) === 'manual')
      .map((c) => c[1]),
  );
  return [...spec.matchAll(/^### (REQ-\d{3}[a-z]?) .*\((?:M\b|v[23] Must\b)/gm)]
    .map((m) => m[1])
    .filter((id) => !manual.has(id));
}

/** REQ ids named anywhere in a test file's text. */
export function namedIds(texts) {
  const covered = new Set();
  for (const t of texts) for (const m of t.matchAll(/REQ-\d{3}[a-z]?/g)) covered.add(m[0]);
  return covered;
}

const testFiles = (roots) => {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(test|spec)\.[cm]?[tj]sx?$/.test(name)) out.push(p);
    }
  };
  for (const root of roots) {
    try {
      walk(root);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return out;
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const must = mustHaveIds(
    readFileSync('specs/requirements.md', 'utf8'),
    readFileSync('docs/traceability.md', 'utf8'),
  );
  const covered = namedIds(
    testFiles(['apps', 'packages', 'test', 'examples']).map((f) => readFileSync(f, 'utf8')),
  );
  const missing = must.filter((id) => !covered.has(id));
  console.log(`Must Have: ${must.length}, covered: ${must.length - missing.length}`);
  if (missing.length) {
    console.log(`No test yet: ${missing.join(', ')}`);
    if (process.argv.includes('--strict')) process.exit(1);
  }
}
