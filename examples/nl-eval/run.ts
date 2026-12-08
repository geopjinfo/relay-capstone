import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { OpenAiCompatibleProvider } from '@relay/clients';
import { loadCatalog, type AiProvider } from '@relay/engine';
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
// `adversarial` (REQ-561). Needs AI_BASE_URL, AI_MODEL and AI_API_KEY for an OpenAI-compatible
// endpoint, plus AI_PROVIDER_ROUTING on OpenRouter; the pack's mock LLM answers prose, so every
// case would fail on it. Run by hand; three full runs publish with `pnpm eval:publish --suite nl`.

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
// Each suite file's sha256, so `pnpm eval:publish` can show which cases a run measured.
const suiteSha256: Partial<Record<NlSuite, string>> = {};
const readSuite = (suite: NlSuite): string => {
  const text = read(SUITE_FILES[suite]);
  suiteSha256[suite] = createHash('sha256').update(text).digest('hex');
  return text;
};
let suites: readonly NlSuite[];
let pack: ReturnType<typeof readScoredSuite> = [];
let heldOut: ReturnType<typeof readScoredSuite> = [];
let adversarialCases: ReturnType<typeof readAdversarialSuite> = [];
try {
  suites = suitesFrom(process.argv.slice(2));
  if (suites.includes('pack')) pack = readScoredSuite('pack', readSuite('pack'));
  if (suites.includes('held_out')) heldOut = readScoredSuite('held_out', readSuite('held_out'));
  if (suites.includes('adversarial'))
    adversarialCases = readAdversarialSuite(readSuite('adversarial'));
} catch (err) {
  if (!(err instanceof SuiteError)) throw err;
  process.stderr.write(`eval:nl: ${err.message}\n`);
  process.exit(2);
}
// OpenRouter's provider pin (REQ-288), sent like the worker sends it and copied to the report,
// so a published run shows the pin the answers actually came through.
const routingText = process.env.AI_PROVIDER_ROUTING ?? '';
let routing: Readonly<Record<string, unknown>> | null = null;
if (routingText.trim() !== '') {
  let parsed: unknown;
  try {
    parsed = JSON.parse(routingText);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    process.stderr.write('eval:nl: AI_PROVIDER_ROUTING must be a JSON object\n');
    process.exit(2);
  }
  routing = Object.fromEntries(Object.entries(parsed));
}
const provider = new OpenAiCompatibleProvider({
  baseUrl,
  apiKey,
  maxResponseBytes: 1_048_576,
  ...(routing === null ? {} : { routing }),
});
// Every model the endpoint said answered: a published run is refused unless they are the pin.
const modelsReturned = new Set<string>();
const ai: AiProvider = {
  async complete(request, signal) {
    const response = await provider.complete(request, signal);
    modelsReturned.add(response.model);
    return response;
  },
};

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
  models_returned: [...modelsReturned].sort(),
  base_url: baseUrl,
  routing,
  prompt_version: PROMPT_VERSION,
  suite_sha256: suiteSha256,
  date: new Date().toISOString(),
  duration_ms: Date.now() - started,
};
const text = `${JSON.stringify(result, null, 2)}\n`;
process.stdout.write(text);
if (out !== undefined) writeFileSync(out, text);
