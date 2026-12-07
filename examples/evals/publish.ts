import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pageFile, renderPage } from './page.js';
import { overBudget, readRun, RELEASE_BUDGET_USD } from './run-file.js';
import { loadRuns } from './runs.js';
import {
  foldTrustdeskReports,
  ReportError,
  trustdeskPrompts,
  type TrustdeskRepeats,
} from './trustdesk.js';

// `pnpm eval:publish --suite trustdesk --release <name> --cost-usd <n> <report> <report> <report>`
// (REQ-550): three real-model reports from the same checkout become docs/evals/runs/<id>.json and
// the page docs/evals/<id>.md. Model, base URL and provider pin come from the same AI_MODEL,
// AI_BASE_URL and AI_PROVIDER_ROUTING the worker ran with. Exit 0 written, 2 refused.

const root = new URL('../../', import.meta.url);
const evalsDir = new URL('docs/evals/', root);
const runsDir = new URL('docs/evals/runs/', root);

function refuse(message: string): never {
  process.stderr.write(`eval:publish refused: ${message}\n`);
  process.exit(2);
}

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i === -1 ? undefined : process.argv[i + 1];
  if (v === undefined || v.startsWith('--')) refuse(`${name} is required`);
  return v;
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function main(): void {
  const suite = arg('--suite');
  if (suite !== 'trustdesk') refuse(`no publisher for suite ${suite}`);
  const release = arg('--release');
  const cost = Number(arg('--cost-usd'));
  const files = process.argv
    .slice(2)
    .filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
  // The prompt hashes are read from this checkout, so it must be the one the reports ran on.
  if (git('status', '--porcelain', '--untracked-files=no') !== '')
    refuse('the checkout has uncommitted changes; publish from the commit the evals ran on');
  const commit = git('rev-parse', 'HEAD');

  const folded = ((): TrustdeskRepeats => {
    try {
      return foldTrustdeskReports(files.map((f): unknown => JSON.parse(readFileSync(f, 'utf8'))));
    } catch (err) {
      if (err instanceof ReportError || err instanceof SyntaxError) refuse(err.message);
      throw err;
    }
  })();
  const workflow: unknown = JSON.parse(
    readFileSync(new URL('examples/support-triage/trustdesk-workflow.json', root), 'utf8'),
  );
  const routingText = process.env.AI_PROVIDER_ROUTING ?? '';
  const routing: unknown = routingText.trim() === '' ? null : JSON.parse(routingText);
  const date = new Date().toISOString().slice(0, 10);
  const existing = loadRuns(runsDir);
  let id = `${suite}-${date}`;
  for (let n = 2; existing.some((e) => e.run.id === id); n += 1)
    id = `${suite}-${date}-${String(n)}`;
  const { run, problems } = readRun({
    id,
    suite,
    release,
    date,
    commit,
    model: {
      slug: process.env.AI_MODEL ?? '',
      base_url: process.env.AI_BASE_URL ?? '',
      routing,
      temperature: 0,
    },
    prompts: trustdeskPrompts(workflow),
    ...folded,
    cost_usd: cost,
  });
  if (problems.length > 0) refuse(problems.join('; '));
  const over = overBudget([...existing.map((e) => e.run), run]);
  if (over.length > 0)
    refuse(
      over
        .map(
          (o) =>
            `release ${o.release} would spend $${String(o.usd)}, over the $${String(RELEASE_BUDGET_USD)} cap`,
        )
        .join('; '),
    );
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(new URL(`${id}.json`, runsDir), `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync(new URL(pageFile(run), evalsDir), renderPage(run));
  process.stdout.write(`wrote docs/evals/runs/${id}.json and docs/evals/${pageFile(run)}\n`);
}

main();
