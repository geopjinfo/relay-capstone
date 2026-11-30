// pnpm check:bundle: the console's build against its bundle budget (REQ-088, REQ-244).
// - Initial JavaScript: what index.html loads before any lazy import (its module scripts and
//   modulepreload links), gzipped, within INITIAL_BUDGET_KB.
// - Lazy groups (apps/console/bundle-budget.ts): no chunk of a group is in the first load,
//   and a group with a budget stays within it.
// `--dist <dir>` checks another build; the default is apps/console/dist.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { INITIAL_BUDGET_KB, isGroupChunk, LAZY_GROUPS } from '../apps/console/bundle-budget.ts';

const kb = (bytes) => `${(bytes / 1024).toFixed(1).padStart(8)} KB`;
const gzipped = (file) => gzipSync(readFileSync(file)).length;

/** The dist-relative files index.html loads up front: module scripts and modulepreloads. */
export function initialFiles(dist, html) {
  const refs = new Set();
  for (const m of html.matchAll(/<script[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)) refs.add(m[1]);
  for (const m of html.matchAll(/<link[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/g)) {
    refs.add(m[1]);
  }
  const files = [];
  const missing = [];
  for (const ref of refs) {
    // Vite writes root-relative paths under its `base` (/console/), so drop leading segments
    // until the path names a file in dist; an external URL isn't in the bundle at all.
    if (/^[a-z]+:\/\//i.test(ref)) continue;
    const parts = ref.replace(/^\//, '').split('/');
    let file;
    for (let i = 0; i < parts.length && file === undefined; i++) {
      const candidate = parts.slice(i).join('/');
      if (existsSync(join(dist, candidate))) file = candidate;
    }
    if (file === undefined) missing.push(ref);
    else files.push(file);
  }
  return { files, missing };
}

/** The lazy group a built file belongs to, by its `<name>-<hash>.js` name, or null. */
export function groupOfFile(file, groups = LAZY_GROUPS) {
  return groups.find((g) => isGroupChunk(file, g.name))?.name ?? null;
}

/** Checks a build; `failures` is empty when it keeps the budget. */
export function checkBundle(dist, budget = { initialKb: INITIAL_BUDGET_KB, groups: LAZY_GROUPS }) {
  const lines = [];
  const failures = [];
  const indexFile = join(dist, 'index.html');
  if (!existsSync(indexFile)) {
    return { lines, failures: [`${indexFile} is missing; run pnpm build first`], initialBytes: 0 };
  }
  const { files, missing } = initialFiles(dist, readFileSync(indexFile, 'utf8'));
  for (const ref of missing) failures.push(`${ref} from index.html is not in the build`);
  if (files.length === 0 && missing.length === 0)
    failures.push('index.html loads no module script');

  let initialBytes = 0;
  for (const file of files) {
    const bytes = gzipped(join(dist, file));
    initialBytes += bytes;
    lines.push(`${kb(bytes)}  ${file}`);
    const group = groupOfFile(file, budget.groups);
    if (group !== null)
      failures.push(`${file} is in the first load, but the ${group} group is lazy`);
  }
  const within = initialBytes <= budget.initialKb * 1024;
  lines.push(
    `${kb(initialBytes)}  initial JS gzipped, ${within ? 'within' : 'OVER'} the ${budget.initialKb} KB budget`,
  );
  if (!within)
    failures.push(
      `initial JS is ${(initialBytes / 1024).toFixed(1)} KB, over ${budget.initialKb} KB`,
    );

  const assets = existsSync(join(dist, 'assets'))
    ? readdirSync(join(dist, 'assets')).filter((f) => f.endsWith('.js'))
    : [];
  for (const group of budget.groups) {
    const chunks = assets.filter((f) => groupOfFile(f, [group]) !== null);
    if (chunks.length === 0) {
      lines.push(`${kb(0)}  ${group.name} (lazy): not built yet`);
      continue;
    }
    const bytes = chunks.reduce((sum, f) => sum + gzipped(join(dist, 'assets', f)), 0);
    const limit = group.budgetKb === null ? 'no own budget' : `${group.budgetKb} KB budget`;
    lines.push(`${kb(bytes)}  ${group.name} (lazy), ${chunks.length} chunk(s), ${limit}`);
    if (group.budgetKb !== null && bytes > group.budgetKb * 1024) {
      failures.push(
        `the ${group.name} group is ${(bytes / 1024).toFixed(1)} KB, over ${group.budgetKb} KB`,
      );
    }
  }
  return { lines, failures, initialBytes };
}

// Compared as real paths, so a symlink, a space in the path or Windows can't skip the check.
const invoked = process.argv[1];
if (
  invoked !== undefined &&
  realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
) {
  const i = process.argv.indexOf('--dist');
  const dist =
    i > 0 && process.argv[i + 1] !== undefined
      ? process.argv[i + 1]
      : fileURLToPath(new URL('../apps/console/dist/', import.meta.url));
  const { lines, failures } = checkBundle(dist);
  for (const line of lines) console.log(line);
  for (const failure of failures) console.error(`check:bundle: ${failure}`);
  process.exit(failures.length === 0 ? 0 : 1);
}
