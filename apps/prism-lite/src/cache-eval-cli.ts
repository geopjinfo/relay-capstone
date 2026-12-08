import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadOnnxEmbedder } from './clients/onnx-embedder.js';
import { MINILM_MODEL_SHA256 } from './config.js';
import { evaluateCache, formatCacheReport, scoreCases } from './domain/cache/eval.js';
import {
  CACHE_HELD_OUT_SHA256,
  CALIBRATION_SHA256,
  parseParaphraseCases,
} from './domain/cache/paraphrase-set.js';
import { similarity, type Embedder } from './domain/embedding/embedder.js';
import { createFakeEmbedder } from './domain/embedding/fake-embedder.js';
import { normalizePrompt } from './services/semantic-cache.js';

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const CALIBRATION = 'data/cache/calibration.jsonl';
const HELD_OUT = 'data/cache/heldout.jsonl';
const MINILM_DIR = '/relay/models/minilm-1';
const USAGE = [
  'usage: pnpm prism:eval:cache --vocab-sha256 <hex> [--model <onnx>] [--model-sha256 <hex>]',
  '         [--vocab <txt>] [--max-tokens <n>] [--threshold <0..1>] [--out <report.json>]',
  '       pnpm prism:eval:cache --fake [--threshold <0..1>] [--out <report.json>]',
].join('\n');

// LF only, so a CRLF checkout reads and hashes the same data.
const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Scores as the gateway looks up: an exact match once normalised is 1, without embedding. */
export function similarityWith(embedder: Embedder) {
  const vectors = new Map<string, Promise<Float32Array>>();
  const vectorOf = (text: string) => {
    let v = vectors.get(text);
    if (v === undefined) {
      v = embedder.embed(text);
      vectors.set(text, v);
    }
    return v;
  };
  return async (cached: string, query: string): Promise<number> =>
    normalizePrompt(cached) === normalizePrompt(query)
      ? 1
      : similarity(await vectorOf(cached), await vectorOf(query));
}

/**
 * `pnpm prism:eval:cache` (REQ-526). It picks the threshold on calibration, scores held-out at it
 * and exits 0 whatever the numbers are. It exits 2 when either split isn't the file D-1443
 * hashed, and 1 on a bad flag or a model that won't load. `--fake` runs the word-hash stand-in, so
 * the harness can be run anywhere; its numbers say nothing about the cache.
 */
export async function runCacheEval(argv: readonly string[], appDir: string): Promise<CliResult> {
  const fail = (code: number, message: string): CliResult => ({
    code,
    stdout: '',
    stderr: `${message}\n`,
  });
  let values: {
    fake?: boolean;
    model?: string;
    'model-sha256'?: string;
    vocab?: string;
    'vocab-sha256'?: string;
    'max-tokens'?: string;
    threshold?: string;
    out?: string;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        fake: { type: 'boolean' },
        model: { type: 'string' },
        'model-sha256': { type: 'string' },
        vocab: { type: 'string' },
        'vocab-sha256': { type: 'string' },
        'max-tokens': { type: 'string' },
        threshold: { type: 'string' },
        out: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return fail(1, `${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
  }
  let given: number | undefined;
  if (values.threshold !== undefined) {
    given = Number(values.threshold);
    if (!(Number.isFinite(given) && given > 0 && given <= 1)) {
      return fail(1, `--threshold must be above 0 and at most 1\n${USAGE}`);
    }
  }
  const maxTokens = Number(values['max-tokens'] ?? '256');
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 8 || maxTokens > 512) {
    return fail(1, `--max-tokens must be a whole number from 8 to 512\n${USAGE}`);
  }
  const modelFlags = ['model', 'model-sha256', 'vocab', 'vocab-sha256', 'max-tokens'] as const;
  if (values.fake === true && modelFlags.some((f) => values[f] !== undefined)) {
    return fail(1, `--fake takes no model flags\n${USAGE}`);
  }
  if (values.fake !== true && values['vocab-sha256'] === undefined) {
    return fail(1, `--vocab-sha256 is required unless --fake\n${USAGE}`);
  }

  const calibrationPath = resolve(appDir, CALIBRATION);
  const heldOutPath = resolve(appDir, HELD_OUT);
  let embedder: Embedder | undefined;
  try {
    const calibrationText = read(calibrationPath);
    const heldOutText = read(heldOutPath);
    for (const [path, text, pinned] of [
      [CALIBRATION, calibrationText, CALIBRATION_SHA256],
      [HELD_OUT, heldOutText, CACHE_HELD_OUT_SHA256],
    ] as const) {
      const sha = sha256(text);
      if (sha !== pinned) return fail(2, `${path} is not the set D-1443 hashed (got ${sha})`);
    }
    const calibration = parseParaphraseCases(calibrationText, CALIBRATION);
    const heldOut = parseParaphraseCases(heldOutText, HELD_OUT);

    embedder =
      values.fake === true
        ? createFakeEmbedder(384)
        : await loadOnnxEmbedder({
            // The file's own name, so a report on another model can't pass for MiniLM.
            name: values.model === undefined ? 'minilm-1' : basename(values.model, '.onnx'),
            modelPath: resolve(values.model ?? `${MINILM_DIR}/model.onnx`),
            modelSha256: values['model-sha256'] ?? MINILM_MODEL_SHA256,
            vocabPath: resolve(values.vocab ?? `${MINILM_DIR}/vocab.txt`),
            vocabSha256: values['vocab-sha256'] ?? '',
            maxTokens,
          });
    const sim = similarityWith(embedder);
    const report = evaluateCache(
      embedder.model,
      await scoreCases(calibration, sim),
      await scoreCases(heldOut, sim),
      given,
    );
    // The JSON first: a report on stdout must mean every output was written.
    if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    return {
      code: 0,
      stdout: formatCacheReport(
        report,
        {
          calibration: `${CALIBRATION} (sha256:${CALIBRATION_SHA256.slice(0, 16)})`,
          heldOut: `${HELD_OUT} (sha256:${CACHE_HELD_OUT_SHA256.slice(0, 16)})`,
        },
        values.fake === true
          ? 'fake embedder: word hashes, not meaning; these numbers say nothing about the cache'
          : undefined,
      ),
      stderr: '',
    };
  } catch (err) {
    return fail(1, err instanceof Error ? err.message : String(err));
  } finally {
    // A finished report stands even if the session won't release.
    await embedder?.close().catch(() => undefined);
  }
}
