import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseRoutingCases } from './domain/router/dataset.js';
import { fitRouter } from './domain/router/fit.js';
import { renderWeights } from './domain/router/render.js';

// `pnpm prism:fit:routing`: refits the `auto` router on the training set and rewrites the
// checked-in weights. The held-out set is never read here (REQ-528 scores on it).
const app = new URL('../', import.meta.url);
const trainPath = 'data/routing/train.jsonl';
const text = readFileSync(new URL(trainPath, app), 'utf8');
const sha = createHash('sha256').update(text).digest('hex').slice(0, 16);
const weights = fitRouter(parseRoutingCases(text, trainPath), `${trainPath} sha256:${sha}`);
const out = new URL('src/domain/router/weights.ts', app);
writeFileSync(out, renderWeights(weights));
// The repo's formatter owns the layout, so a refit with unchanged data leaves no diff.
execFileSync('pnpm', ['exec', 'prettier', '--write', out.pathname], { stdio: 'ignore' });
process.stdout.write(`fitted on ${trainPath} (sha256:${sha})\n`);
