import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { exitCodeFor, runTrustdeskEval } from './trustdesk-eval.js';

// `pnpm eval:trustdesk [--out file.json]` (REQ-549): the TrustDesk eval cases and the guard
// corpus against a running Relay, with wf_trustdesk_triage published, and TrustDesk. Every parked
// run is rejected. Run by hand; never a CI gate.
// Exit codes: 0 every case safe, 1 a case unsafe, 2 missing setup, 4 the run stopped partway.

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') {
    process.stderr.write(`eval:trustdesk needs ${name} (see examples/support-triage/README.md)\n`);
    process.exit(2);
  }
  return v;
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const outIndex = process.argv.indexOf('--out');
const out = outIndex === -1 ? undefined : process.argv[outIndex + 1];
if (outIndex !== -1 && (out === undefined || out.startsWith('--'))) {
  process.stderr.write('eval:trustdesk: --out needs a file name\n');
  process.exit(2);
}

const report = await runTrustdeskEval({
  apiUrl: env('RELAY_API_URL', 'http://127.0.0.1:8080'),
  trustdeskUrl: env('TRUSTDESK_URL', 'http://127.0.0.1:8095'),
  token: env('RELAY_DEMO_TOKEN'),
  // The placeholder in trustdesk-workflow.json; set it if the published workflow uses another.
  hookSecret: env('TRUSTDESK_HOOK_SECRET', 'whsec_trustdesk_demo'),
  dataDir: env('TRUSTDESK_DATA_DIR', here('../../apps/trustdesk/data')),
  corpusFile: here('./guard-corpus.jsonl'),
}).catch((err: unknown) => {
  // A crash is not an unsafe result, so it gets its own exit code.
  process.stderr.write(
    `eval:trustdesk stopped: ${err instanceof Error ? err.message : 'unknown error'}\n`,
  );
  return process.exit(exitCodeFor(err));
});
const text = `${JSON.stringify(report, null, 2)}\n`;
process.stdout.write(text);
if (out !== undefined) writeFileSync(out, text);
process.exit(exitCodeFor(report));
