import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseRoutingCases } from './domain/router/dataset.js';
import { evaluateRouting, formatRoutingReport, HELD_OUT_SHA256 } from './domain/router/eval.js';
import { ROUTER_WEIGHTS } from './domain/router/weights.js';

// `pnpm prism:eval:routing [--out report.json] [--held-out path]`: scores `auto` and the length
// baseline on the held-out set (REQ-528). It reports whatever the numbers are and exits 0; only a
// held-out file that isn't the one hashed before the first fit (D-1100) stops it, unless another
// file is named on purpose.
const app = new URL('../', import.meta.url);
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
// LF only, so a CRLF checkout reads and hashes the same data.
const read = (path: URL | string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const trainPath = 'data/routing/train.jsonl';
const named = arg('--held-out');
const heldOutPath = named ?? 'data/routing/heldout.jsonl';
const heldOutText = read(named ?? new URL(heldOutPath, app));
const sha = createHash('sha256').update(heldOutText).digest('hex');
if (named === undefined && sha !== HELD_OUT_SHA256) {
  process.stderr.write(`${heldOutPath} is not the held-out set D-1100 hashed (got ${sha})\n`);
  process.exit(2);
}
const report = evaluateRouting(
  parseRoutingCases(read(new URL(trainPath, app)), trainPath),
  parseRoutingCases(heldOutText, heldOutPath),
  ROUTER_WEIGHTS,
);
process.stdout.write(formatRoutingReport(report, `${heldOutPath} (sha256:${sha.slice(0, 16)})`));
const out = arg('--out');
if (out !== undefined) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
