import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/embedder/${name}`, import.meta.url));
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

// Nothing listens here: the embedder loads before the gateway touches its database, so these
// runs never get that far, or fail on the database only after the embedder is ready.
const NO_DATABASE = 'postgres://prism:prism@127.0.0.1:1/prism';

/** Runs the real gateway entry point until it exits, or kills it after `ms`. */
function runGateway(env: Record<string, string>, ms: number) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--conditions=@relay/source', 'src/main.ts'],
    {
      cwd: APP_DIR,
      env: { PATH: process.env['PATH'] ?? '', PRISM_DATABASE_URL: NO_DATABASE, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: ms,
      killSignal: 'SIGKILL',
    },
  );
  let out = '';
  child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
  child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    child.once('close', (code) => {
      resolve({ code, out });
    });
  });
}

const onnx = {
  PRISM_EMBEDDER: 'onnx',
  PRISM_EMBED_MODEL_PATH: fixture('tiny-bert.onnx'),
  PRISM_EMBED_MODEL_SHA256: sha256(fixture('tiny-bert.onnx')),
  PRISM_EMBED_VOCAB_PATH: fixture('vocab.txt'),
  PRISM_EMBED_VOCAB_SHA256: sha256(fixture('vocab.txt')),
};

it('REQ-525: the gateway stops before its database when a model file is not the pinned one', async () => {
  const run = await runGateway({ ...onnx, PRISM_EMBED_MODEL_SHA256: '0'.repeat(64) }, 20_000);
  expect(run.code, run.out).toBe(1);
  expect(run.out).toContain('embedding model refused');
  expect(run.out).toContain(`has sha256 ${onnx.PRISM_EMBED_MODEL_SHA256}`);
  expect(run.out).not.toContain('ECONNREFUSED');
}, 30_000);

it('REQ-525: the gateway loads the pinned model at start and names it', async () => {
  const run = await runGateway(onnx, 20_000);
  const ready = run.out
    .split('\n')
    .filter((l) => l.includes('"embedder ready"'))
    .map((l): unknown => JSON.parse(l));
  expect(ready, run.out).toEqual([
    expect.objectContaining({
      model: `minilm-l6-v2@${onnx.PRISM_EMBED_MODEL_SHA256.slice(0, 12)}`,
      dimensions: 8,
    }),
  ]);
}, 30_000);

it('REQ-525: a pinned file that is not a usable model is refused the same way', async () => {
  const run = await runGateway(
    {
      ...onnx,
      PRISM_EMBED_MODEL_PATH: onnx.PRISM_EMBED_VOCAB_PATH,
      PRISM_EMBED_MODEL_SHA256: onnx.PRISM_EMBED_VOCAB_SHA256,
    },
    20_000,
  );
  expect(run.code, run.out).toBe(1);
  expect(run.out).toContain('embedding model refused');
  expect(run.out).toContain('did not load');
}, 30_000);
