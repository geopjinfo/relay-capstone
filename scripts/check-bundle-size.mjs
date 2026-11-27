// pnpm check:bundle: the console's initial JavaScript after `vite build`, gzipped, against the
// SAD section 2 budget (REQ-088). Initial means what index.html loads before any lazy import:
// its module scripts and modulepreload links.
import { existsSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const BUDGET_BYTES = 200 * 1024;
const dist = new URL('../apps/console/dist/', import.meta.url);
const indexUrl = new URL('index.html', dist);
if (!existsSync(indexUrl)) {
  console.error('check:bundle: apps/console/dist/index.html is missing; run pnpm build first');
  process.exit(2);
}

const html = readFileSync(indexUrl, 'utf8');
const refs = new Set();
for (const m of html.matchAll(/<script[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)) refs.add(m[1]);
for (const m of html.matchAll(/<link[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/g)) {
  refs.add(m[1]);
}
if (refs.size === 0) {
  console.error('check:bundle: index.html references no module script');
  process.exit(2);
}

let total = 0;
for (const ref of refs) {
  // Vite writes root-relative paths; an external URL would not be in the bundle at all.
  if (/^[a-z]+:\/\//i.test(ref)) continue;
  const bytes = gzipSync(readFileSync(new URL(ref.replace(/^\//, ''), dist))).length;
  total += bytes;
  console.log(`${(bytes / 1024).toFixed(1).padStart(8)} KB  ${ref}`);
}
const verdict = total <= BUDGET_BYTES ? 'within' : 'OVER';
console.log(
  `${(total / 1024).toFixed(1).padStart(8)} KB  initial JS gzipped, ${verdict} the 200 KB budget`,
);
process.exit(total <= BUDGET_BYTES ? 0 : 1);
