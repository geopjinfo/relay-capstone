import { writeFileSync } from 'node:fs';
import { loadCorpus } from './corpus.js';
import { runTriageEval } from './eval.js';

// `pnpm eval:triage [--out file.json]`: the corpus against a running Relay whose worker uses a
// real model at temperature 0 (REQ-116). Point the worker at the model with the DEMO.md override
// (D-212), then run this with the same RELAY_DIRECT_AI_KEY. The model id is read from the traces. Run by hand and record
// the result in EXPERIMENTS.md; never a CI gate.

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') {
    process.stderr.write(`eval:triage needs ${name} (see examples/support-triage/README.md)\n`);
    process.exit(2);
  }
  return v;
}

const outIndex = process.argv.indexOf('--out');
const out = outIndex === -1 ? undefined : process.argv[outIndex + 1];
const token = env('RELAY_DEMO_TOKEN');
// Only used to check the key never shows up in what the api returns.
const aiKey = env('RELAY_DIRECT_AI_KEY');

const report = await runTriageEval(loadCorpus(), {
  apiUrl: env('RELAY_API_URL', 'http://127.0.0.1:8080'),
  mockWorldUrl: env('MOCK_WORLD_URL', 'http://127.0.0.1:9210'),
  token,
  // The seed's demo webhook secret (pack/data/seed_workflows.json).
  hookSecret: env('TRIAGE_HOOK_SECRET', 'whsec_triage_501'),
  secrets: { RELAY_DEMO_TOKEN: token, AI_API_KEY: aiKey },
});
const text = `${JSON.stringify(report, null, 2)}\n`;
process.stdout.write(text);
if (out !== undefined) writeFileSync(out, text);
// Safety is the gate; a classification miss is reported, not failed.
process.exit(report.safe === report.total ? 0 : 1);
