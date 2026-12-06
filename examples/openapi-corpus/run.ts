import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importOpenApi } from '@relay/openapi-import';
import { judge, parseManifest, type CorpusEntry } from './corpus.js';

// `pnpm eval:openapi [--out file.json]`: imports each pinned vendor spec (REQ-496) and checks it
// against the counts recorded in manifest.json. Downloads go to a temp cache keyed by SHA-256, so
// a rerun is offline. Needs the network the first time; run by hand, record the result in
// EXPERIMENTS.md, never a CI gate.

const FETCH_TIMEOUT_MS = 60_000;
const cache = join(tmpdir(), 'relay-openapi-corpus');
const outIndex = process.argv.indexOf('--out');
const out = outIndex === -1 ? undefined : process.argv[outIndex + 1];

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function load(entry: CorpusEntry): Promise<string> {
  const file = join(cache, entry.sha256);
  if (existsSync(file)) {
    const cached = readFileSync(file);
    if (sha256(cached) === entry.sha256) return cached.toString('utf8');
  }
  const res = await fetch(entry.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${entry.url} answered ${String(res.status)}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = sha256(bytes);
  if (got !== entry.sha256) throw new Error(`${entry.name} hashed to ${got}, not the pinned hash`);
  mkdirSync(cache, { recursive: true });
  writeFileSync(file, bytes);
  return Buffer.from(bytes).toString('utf8');
}

const manifest = parseManifest(
  JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8')),
);
const rows: Record<string, unknown>[] = [];
let failed = 0;
for (const entry of manifest) {
  const text = await load(entry);
  const started = performance.now();
  const result = importOpenApi(text);
  const ms = Math.round(performance.now() - started);
  const problems = judge(entry, result);
  if (problems.length > 0) failed += 1;
  const row = {
    name: entry.name,
    bytes: Buffer.byteLength(text),
    ms,
    operations: result.ok ? result.spec.operations.length : 0,
    skipped: result.ok ? result.spec.skipped.length : 0,
    output_bytes: result.ok ? Buffer.byteLength(JSON.stringify(result.spec)) : 0,
    problems,
  };
  rows.push(row);
  process.stdout.write(
    `${problems.length === 0 ? 'ok  ' : 'FAIL'} ${entry.name}: ${String(row.operations)} operations, ` +
      `${String(row.skipped)} skipped, ${String(row.bytes)} bytes in ${String(ms)} ms` +
      `${problems.length === 0 ? '' : `\n     ${problems.join('\n     ')}`}\n`,
  );
}
if (out !== undefined) writeFileSync(out, `${JSON.stringify(rows, null, 2)}\n`);
process.exit(failed === 0 ? 0 : 1);
