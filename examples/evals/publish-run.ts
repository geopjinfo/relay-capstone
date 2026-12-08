import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadCatalog } from '@relay/engine';
import { pageFile, renderPage } from './page.js';
import { overBudget, readRun, RELEASE_BUDGET_USD, SUITES, type PromptHash } from './run-file.js';
import { loadRuns } from './runs.js';
import { SUITE_FILES } from '../nl-eval/suites.js';
import {
  fileSha256,
  foldNlReports,
  nlPromptOptionsOf,
  nlPrompts,
  nlPromptSha256,
  nlRanOn,
} from './nl.js';
import { foldTrustdeskReports, trustdeskPrompts, type TrustdeskRepeats } from './trustdesk.js';

// Both suites fold their reports into the same run-file fields.
type FoldedRepeats = TrustdeskRepeats;

// `pnpm eval:publish` (REQ-550): three real-model reports from one clean checkout become
// docs/evals/runs/<id>.json and the page docs/evals/<id>.md. Model, base URL and provider pin
// come from the same AI_MODEL, AI_BASE_URL and AI_PROVIDER_ROUTING the worker ran with.

export interface PublishInput {
  /** Arguments after the command: --suite, --release, --cost-usd and three report paths. */
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The repo root, ending in a slash. */
  readonly root: URL;
  readonly git: (args: readonly string[]) => string;
  readonly now: Date;
}

export type PublishResult =
  | { readonly code: 0; readonly wrote: readonly string[] }
  | { readonly code: 2; readonly reason: string };

class Refused extends Error {}

function flag(args: readonly string[], name: string): string {
  const i = args.indexOf(name);
  const v = i === -1 ? undefined : args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Refused(`${name} is required`);
  return v;
}

function publish(input: PublishInput): string[] {
  const { args, env, root } = input;
  const suite = SUITES.find((s) => s === flag(args, '--suite'));
  if (suite === undefined)
    throw new Refused(`no publisher for suite ${flag(args, '--suite')}; use ${SUITES.join(', ')}`);
  const release = flag(args, '--release');
  const costText = flag(args, '--cost-usd');
  if (!/^\d+(\.\d+)?$/.test(costText))
    throw new Refused('--cost-usd must be a dollar amount such as 1.84');
  const files = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] ?? '').startsWith('--'));
  // The prompt hashes are read from this checkout, so it must be the one the reports ran on.
  if (input.git(['status', '--porcelain', '--untracked-files=no']) !== '')
    throw new Refused(
      'the checkout has uncommitted changes; publish from the commit the evals ran on',
    );
  const commit = input.git(['rev-parse', 'HEAD']);

  const reports = files.map((f): unknown => JSON.parse(readFileSync(f, 'utf8')));
  const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
  const routingText = env.AI_PROVIDER_ROUTING ?? '';
  const routing: unknown = routingText.trim() === '' ? null : JSON.parse(routingText);
  // Checked by readRun below, so an unknown value is a refusal that names the field.
  const reasoningText = (env.AI_REASONING_EFFORT ?? '').trim();
  const reasoningEffort = reasoningText === '' ? null : reasoningText;
  let prompts: PromptHash[];
  let folded: FoldedRepeats;
  // The TrustDesk stack's worker called the model, not this shell (D-1920).
  let workerEffort: string | null | undefined;
  if (suite === 'trustdesk') {
    prompts = trustdeskPrompts(readJson('examples/support-triage/trustdesk-workflow.json'));
    const { reasoning_effort, ...rest } = foldTrustdeskReports(reports);
    workerEffort = reasoning_effort;
    folded = rest;
  } else {
    const catalog = loadCatalog(readJson('pack/data/node_catalog.json'));
    const fileHash = (path: string) => fileSha256(readFileSync(new URL(path, root), 'utf8'));
    // A `--questions` run (REQ-328) is checked against the questions prompt, not the v1 one.
    const prompt = nlPromptOptionsOf(reports);
    prompts = nlPrompts(catalog, prompt);
    const { ran, ...rest } = foldNlReports(reports, {
      prompt_sha256: nlPromptSha256(catalog, prompt),
      pack_sha256: fileHash(SUITE_FILES.pack),
      adversarial_sha256: fileHash(SUITE_FILES.adversarial),
    });
    // eval:nl records its own endpoint, so the published one must be what it really called.
    if (ran !== nlRanOn(env.AI_MODEL ?? '', env.AI_BASE_URL ?? '', routing, reasoningEffort))
      throw new Refused(
        'the reports ran on a different AI_MODEL, AI_BASE_URL, AI_PROVIDER_ROUTING or AI_REASONING_EFFORT than this shell exports',
      );
    folded = rest;
  }
  const runsDir = new URL('docs/evals/runs/', root);
  const existing = loadRuns(runsDir);
  const broken = existing.filter((e) => e.problems.length > 0).map((e) => e.file);
  if (broken.length > 0)
    throw new Refused(`fix the published run files first: ${broken.join(', ')}`);
  const date = input.now.toISOString().slice(0, 10);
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
      slug: env.AI_MODEL ?? '',
      base_url: env.AI_BASE_URL ?? '',
      routing,
      reasoning_effort: reasoningEffort,
      temperature: 0,
    },
    prompts,
    ...folded,
    cost_usd: Number(costText),
  });
  if (problems.length > 0) throw new Refused(problems.join('; '));
  if (workerEffort !== undefined && workerEffort !== run.model.reasoning_effort)
    throw new Refused(
      `the reports ran with reasoning effort ${workerEffort ?? 'unset'}, but this shell exports AI_REASONING_EFFORT=${run.model.reasoning_effort ?? ''}`,
    );
  const over = overBudget([...existing.map((e) => e.run), run]);
  if (over.length > 0)
    throw new Refused(
      over
        .map(
          (o) =>
            `release ${o.release} would spend $${String(o.usd)}, over the $${String(RELEASE_BUDGET_USD)} cap`,
        )
        .join('; '),
    );
  mkdirSync(runsDir, { recursive: true });
  const runFile = `docs/evals/runs/${id}.json`;
  const page = `docs/evals/${pageFile(run)}`;
  writeFileSync(new URL(runFile, root), `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync(new URL(page, root), renderPage(run));
  return [runFile, page];
}

/** Writes the run file and page, or says why not; every failure, a crash included, is a refusal. */
export function publishRun(input: PublishInput): PublishResult {
  try {
    return { code: 0, wrote: publish(input) };
  } catch (err) {
    return { code: 2, reason: err instanceof Error ? err.message : 'unknown error' };
  }
}
