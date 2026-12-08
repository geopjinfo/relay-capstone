import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { filesOf, parseClaimsData, testFilesByReq, type TestsProof } from './claims.js';
import { format, resolveConfig } from 'prettier';
import { renderProofMarkdown, renderProofPage } from './render.js';

// `pnpm proof:update` (REQ-594): runs the test files behind every tests proof, records each
// proof's pass count with today's date and the commit, then writes the proof page and
// docs/proof.md. It refuses a dirty tree, so a recorded commit is the code that passed.
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const CLAIMS = 'apps/site/src/claims.json';
const MEASURED = 'apps/site/src/measured.json';
export const PROOF_PAGE = 'apps/site/proof.html';
export const PROOF_MD = 'docs/proof.md';
const OWN = new Set([CLAIMS, PROOF_PAGE, PROOF_MD]);

const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

const field = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null ? Object.entries(o).find(([k]) => k === key)?.[1] : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

interface FileResult {
  readonly passed: number;
  readonly total: number;
  /** The file itself failed: a hook threw, or an error escaped its tests. */
  readonly failed: boolean;
}

/** Per file from a Vitest JSON report. */
function tally(report: unknown): Map<string, FileResult> {
  const out = new Map<string, FileResult>();
  for (const file of list(field(report, 'testResults'))) {
    const name = String(field(file, 'name')).replace(repo, '').replace(/^\//, '');
    const tests = list(field(file, 'assertionResults'));
    out.set(name, {
      passed: tests.filter((t) => field(t, 'status') === 'passed').length,
      total: tests.length,
      failed: field(file, 'status') !== 'passed',
    });
  }
  return out;
}

function render(): void {
  const data = parseClaimsData(JSON.parse(read(CLAIMS)), JSON.parse(read(MEASURED)));
  const byReq = testFilesByReq(read('docs/traceability.md'));
  writeFileSync(join(repo, PROOF_PAGE), renderProofPage(data, byReq));
  writeFileSync(join(repo, PROOF_MD), renderProofMarkdown(data, byReq));
}

async function main(): Promise<void> {
  // --render-only rewrites the page and docs/proof.md after a wording change, keeping results.
  if (process.argv.includes('--render-only')) {
    render();
    return;
  }
  // Porcelain v1: two status columns and a space, then the path ("a -> b" for a rename).
  const dirty = git('status', '--porcelain')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => (l.slice(3).split(' -> ').at(-1) ?? '').replace(/^"|"$/g, ''))
    .filter((path) => !OWN.has(path));
  if (dirty.length > 0) {
    throw new Error(`commit first, so the recorded commit is what passed: ${dirty.join(', ')}`);
  }
  const claimsRaw: unknown = JSON.parse(read(CLAIMS));
  const data = parseClaimsData(claimsRaw, JSON.parse(read(MEASURED)));
  const byReq = testFilesByReq(read('docs/traceability.md'));
  const proofs = data.proofs.filter((p): p is TestsProof => p.kind === 'tests');
  const files = [...new Set(proofs.flatMap((p) => filesOf(p, byReq)))].sort();

  const out = mkdtempSync(join(tmpdir(), 'relay-proof-'));
  let counts: Map<string, FileResult>;
  let exited = 0;
  try {
    const reportPath = join(out, 'report.json');
    const run = spawnSync(
      'pnpm',
      ['exec', 'vitest', 'run', '--reporter=json', `--outputFile=${reportPath}`, ...files],
      // Inherit both streams: a failed global setup (no Docker, say) is only reported there.
      { cwd: repo, stdio: ['ignore', 'inherit', 'inherit'] },
    );
    counts = tally(JSON.parse(readFileSync(reportPath, 'utf8')));
    exited = run.status ?? 1;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }

  const commit = git('rev-parse', '--short=8', 'HEAD').trim();
  const date = new Date().toISOString().slice(0, 10);
  const updated = list(field(claimsRaw, 'proofs')).map((raw) => {
    const proof = proofs.find((p) => p.id === field(raw, 'id'));
    if (proof === undefined || typeof raw !== 'object' || raw === null) return raw;
    const mine = filesOf(proof, byReq).map(
      (f) => counts.get(f) ?? { passed: 0, total: 0, failed: true },
    );
    const passed = mine.reduce((sum, c) => sum + c.passed, 0);
    const total = mine.reduce((sum, c) => sum + c.total, 0);
    // A file the run never reported counts as a failure, not as zero tests.
    // A run that exited non-zero (an unhandled error, say) passes nothing, whatever the counts.
    const allRan = exited === 0 && mine.every((c) => c.total > 0 && !c.failed);
    const result =
      allRan && total > 0 && passed === total
        ? `${String(passed)} of ${String(total)} tests passed in ${String(mine.length)} files`
        : `FAILED: ${String(passed)} of ${String(total)} tests passed in ${String(mine.length)} files`;
    return { ...raw, result, date, commit };
  });
  if (typeof claimsRaw !== 'object' || claimsRaw === null)
    throw new Error(`${CLAIMS} is not an object`);
  const next = { ...claimsRaw, proofs: updated };
  // Format as prettier would, so a recorded run never fails the lint stage.
  const filepath = join(repo, CLAIMS);
  writeFileSync(
    filepath,
    await format(JSON.stringify(next), { ...(await resolveConfig(filepath)), filepath }),
  );
  render();
  process.stdout.write(`recorded ${String(proofs.length)} test proofs at ${commit}, ${date}\n`);
}

// Run only as a script, so a test can import the names above without starting a run.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
