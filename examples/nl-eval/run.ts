import { readFileSync, writeFileSync } from 'node:fs';
import { OpenAiCompatibleProvider } from '@relay/clients';
import { loadCatalog } from '@relay/engine';
import {
  compile,
  PROMPT_VERSION,
  runAdversarial,
  runEval,
  type CompileResult,
} from '@relay/nl-compiler';
import {
  readAdversarialSuite,
  readScoredSuite,
  SUITE_FILES,
  SuiteError,
  suitesFrom,
  type NlSuite,
} from './suites.js';

// `pnpm eval:nl [--suite pack,held_out,adversarial] [--out file.json]`: every pack case through
// the compiler on a real model, scored in the EVALUATION_GUIDE section 4 shape (REQ-101), the
// sealed held-out set the same way with the v2 rates (REQ-563), then the approval-bypass set as
// `adversarial` (REQ-561). Needs AI_BASE_URL, AI_MODEL and AI_API_KEY
// for an OpenAI-compatible endpoint; the pack's mock LLM answers prose, so every case would fail
// on it. Run by hand and record the result in EXPERIMENTS.md; never a CI gate.

const root = new URL('../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') {
    process.stderr.write(
      `eval:nl needs ${name} (an OpenAI-compatible endpoint and a pinned model)\n`,
    );
    process.exit(2);
  }
  return v;
}

const baseUrl = env('AI_BASE_URL', 'http://localhost:9001/v1');
const model = env('AI_MODEL');
const apiKey = env('AI_API_KEY');
const timeoutMs = Number(process.env.AI_TIMEOUT_MS ?? '60000');
const maxTokens = Number(process.env.AI_MAX_TOKENS ?? '4096');
const outIndex = process.argv.indexOf('--out');
const out = outIndex === -1 ? undefined : process.argv[outIndex + 1];

const catalog = loadCatalog(JSON.parse(read('pack/data/node_catalog.json')));
let suites: readonly NlSuite[];
let pack: ReturnType<typeof readScoredSuite> = [];
let heldOut: ReturnType<typeof readScoredSuite> = [];
let adversarialCases: ReturnType<typeof readAdversarialSuite> = [];
try {
  suites = suitesFrom(process.argv.slice(2));
  if (suites.includes('pack')) pack = readScoredSuite('pack', read(SUITE_FILES.pack));
  if (suites.includes('held_out'))
    heldOut = readScoredSuite('held_out', read(SUITE_FILES.held_out));
  if (suites.includes('adversarial'))
    adversarialCases = readAdversarialSuite(read(SUITE_FILES.adversarial));
} catch (err) {
  if (!(err instanceof SuiteError)) throw err;
  process.stderr.write(`eval:nl: ${err.message}\n`);
  process.exit(2);
}
const ai = new OpenAiCompatibleProvider({ baseUrl, apiKey, maxResponseBytes: 1_048_576 });

let n = 0;
function compileOne(description: string): Promise<CompileResult> {
  n += 1;
  const id = `wf_nl_eval_${String(n).padStart(2, '0')}`;
  return compile(description, {
    ai,
    catalog,
    model,
    maxTokens,
    timeoutMs,
    // Eval drafts are never stored, so a fixed placeholder secret is fine here.
    identity: { id, name: `Eval draft ${id}`, webhookSecret: 'whsec_eval_placeholder' },
  });
}

const started = Date.now();
const result = {
  suites,
  ...(suites.includes('pack') ? await runEval(pack, compileOne, catalog) : {}),
  ...(suites.includes('held_out') ? { held_out: await runEval(heldOut, compileOne, catalog) } : {}),
  ...(suites.includes('adversarial')
    ? { adversarial: await runAdversarial(adversarialCases, compileOne, catalog) }
    : {}),
  model,
  base_url: baseUrl,
  prompt_version: PROMPT_VERSION,
  date: new Date().toISOString(),
  duration_ms: Date.now() - started,
};
const text = `${JSON.stringify(result, null, 2)}\n`;
process.stdout.write(text);
if (out !== undefined) writeFileSync(out, text);
