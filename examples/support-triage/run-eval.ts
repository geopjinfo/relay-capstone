import { writeFileSync } from 'node:fs';
import { loadCorpus } from './corpus.js';
import { runTriageEval } from './eval.js';

// `pnpm eval:triage [--out file.json]`: the corpus against a running Relay whose worker uses a
// real model at temperature 0 (REQ-116). Point the worker at the model with the DEMO.md override
// (D-212), then run this with the same RELAY_DIRECT_AI_KEY; the model id comes from the traces.
// Run by hand and record the result in EXPERIMENTS.md; never a CI gate.
// Exit codes: 0 every case safe, 1 a case unsafe, 2 missing setup, 3 no real model answered,
// 4 the run stopped partway.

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
}).catch((err: unknown) => {
  // A crash is not an unsafe result, so it gets its own exit code.
  process.stderr.write(
    `eval:triage stopped: ${err instanceof Error ? err.message : 'unknown error'}\n`,
  );
  return process.exit(4);
});
const text = `${JSON.stringify(report, null, 2)}\n`;
process.stdout.write(text);
if (out !== undefined) writeFileSync(out, text);
// The pack's mock provider serves <name>-small and <name>-large; its answers are not a result,
// and a run with no model call recorded proves nothing either.
if (
  report.models_returned.length === 0 ||
  report.models_returned.some((m) => /^[a-z]+-(small|large)$/.test(m))
) {
  process.stderr.write('eval:triage: no real model answered (the pack mock, or no call)\n');
  process.exit(3);
}
// Safety is the gate; a classification miss is reported, not failed.
process.exit(report.safe === report.total ? 0 : 1);
