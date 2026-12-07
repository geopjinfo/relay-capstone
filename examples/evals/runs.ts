import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { missingPageFields, pageFile, renderPage } from './page.js';
import { overBudget, readRun, type PublishedRun } from './run-file.js';

/** The published run files in a runs folder, each with its problems (REQ-550). */
export function loadRuns(dir: URL): { file: string; run: PublishedRun; problems: string[] }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      const text = readFileSync(new URL(file, dir), 'utf8');
      try {
        const parsed: unknown = JSON.parse(text);
        return { file, ...readRun(parsed) };
      } catch {
        return { file, ...readRun(null), problems: ['the file is not JSON'] };
      }
    });
}

/**
 * The page lint over an evals folder (docs/evals/): every run file valid and named for its id,
 * every page generated from a run file byte for byte with every record field, no page without a
 * run file, and no release over the spend cap.
 */
export function evalPageProblems(evalsDir: URL): string[] {
  const runs = loadRuns(new URL('runs/', evalsDir));
  const out: string[] = [];
  for (const r of runs) {
    out.push(...r.problems.map((p) => `runs/${r.file}: ${p}`));
    if (r.file !== `${r.run.id}.json`) out.push(`runs/${r.file}: named for another id`);
    const page = new URL(pageFile(r.run), evalsDir);
    if (!existsSync(page)) out.push(`runs/${r.file}: has no page ${pageFile(r.run)}`);
    else if (readFileSync(page, 'utf8') !== renderPage(r.run))
      out.push(`${pageFile(r.run)}: differs from what its run file renders`);
  }
  const pages = existsSync(evalsDir)
    ? readdirSync(evalsDir).filter((f) => f.endsWith('.md') && f !== 'README.md')
    : [];
  const fromRuns = new Set(runs.map((r) => pageFile(r.run)));
  for (const page of pages) {
    const missing = missingPageFields(readFileSync(new URL(page, evalsDir), 'utf8'));
    if (missing.length > 0) out.push(`${page}: missing ${missing.join(', ')}`);
    if (!fromRuns.has(page)) out.push(`${page}: has no run file`);
  }
  for (const o of overBudget(runs.map((r) => r.run)))
    out.push(`release ${o.release} spent $${String(o.usd)}, over the cap`);
  return out;
}
