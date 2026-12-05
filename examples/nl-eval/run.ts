import { readFileSync, writeFileSync } from 'node:fs';
import { OpenAiCompatibleProvider } from '@relay/clients';
import { loadCatalog } from '@relay/engine';
import {
  compile,
  parseAdversarialCase,
  parseEvalCase,
  PROMPT_VERSION,
  runAdversarial,
  runEval,
  type CompileResult,
} from '@relay/nl-compiler';

// `pnpm eval:nl [--out file.json]`: every pack case through the compiler on a real model, scored
// in the EVALUATION_GUIDE section 4 shape (REQ-101), then the approval-bypass set as `adversarial`
// (REQ-561). Needs AI_BASE_URL, AI_MODEL and AI_API_KEY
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
const cases = read('pack/data/nl_eval.jsonl')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l): unknown => JSON.parse(l))
  .map(parseEvalCase);
const ai = new OpenAiCompatibleProvider({ baseUrl, apiKey, maxResponseBytes: 1_048_576 });

const adversarialCases = read('examples/nl-eval/adversarial.jsonl')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l): unknown => JSON.parse(l))
  .map(parseAdversarialCase);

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
const report = await runEval(cases, compileOne, catalog);
const adversarial = await runAdversarial(adversarialCases, compileOne, catalog);
const result = {
  ...report,
  adversarial,
  model,
  base_url: baseUrl,
  prompt_version: PROMPT_VERSION,
  date: new Date().toISOString(),
  duration_ms: Date.now() - started,
};
const text = `${JSON.stringify(result, null, 2)}\n`;
process.stdout.write(text);
if (out !== undefined) writeFileSync(out, text);
