import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import { disableOnnxTelemetry } from '../config.js';
import { normalize, type Embedder } from '../domain/embedding/embedder.js';
import { encode, parseVocab, VocabError, type Vocab } from '../domain/embedding/wordpiece.js';

export interface OnnxEmbedderConfig {
  /** A short name for logs and cache rows, such as `minilm-l6-v2`. */
  readonly name: string;
  readonly modelPath: string;
  readonly modelSha256: string;
  readonly vocabPath: string;
  readonly vocabSha256: string;
  /** Tokens per text, [CLS] and [SEP] included; sentence-transformers cuts MiniLM at 256. */
  readonly maxTokens: number;
}

export class EmbedderFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbedderFileError';
  }
}

async function pinned(path: string, sha256: string, what: string): Promise<Buffer> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    throw new EmbedderFileError(`cannot read the ${what} at ${path}: ${String(err)}`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  // A different file gives different vectors, and the cache would compare them with the old ones.
  if (actual !== sha256) {
    throw new EmbedderFileError(`the ${what} at ${path} has sha256 ${actual}, expected ${sha256}`);
  }
  return bytes;
}

/**
 * A sentence-transformers model exported to ONNX (REQ-525): the token vectors of the last layer,
 * averaged over the text's tokens and scaled to unit length, as the model was trained to be used.
 * One thread per run, so a vector doesn't depend on how the work was split.
 */
export async function loadOnnxEmbedder(config: OnnxEmbedderConfig): Promise<Embedder> {
  const [model, vocabBytes] = await Promise.all([
    pinned(config.modelPath, config.modelSha256, 'embedding model'),
    pinned(config.vocabPath, config.vocabSha256, 'embedding vocab'),
  ]);
  let vocab: Vocab;
  try {
    vocab = parseVocab(vocabBytes.toString('utf8'));
  } catch (err) {
    if (!(err instanceof VocabError)) throw err;
    throw new EmbedderFileError(`the embedding vocab at ${config.vocabPath}: ${err.message}`);
  }
  disableOnnxTelemetry();
  let session: InferenceSession;
  try {
    session = await InferenceSession.create(model, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      graphOptimizationLevel: 'all',
    });
  } catch (err) {
    throw new EmbedderFileError(
      `the embedding model at ${config.modelPath} did not load: ${String(err)}`,
    );
  }
  for (const input of ['input_ids', 'attention_mask']) {
    if (!session.inputNames.includes(input)) {
      await session.release();
      throw new EmbedderFileError(`the embedding model has no ${input} input`);
    }
  }
  const typed = session.inputNames.includes('token_type_ids');
  const first = session.outputNames[0];
  if (first === undefined) {
    await session.release();
    throw new EmbedderFileError('the embedding model has no output');
  }
  const output: string = session.outputNames.includes('last_hidden_state')
    ? 'last_hidden_state'
    : first;

  async function run(text: string): Promise<Float32Array> {
    const ids = encode(text, vocab, config.maxTokens);
    const dims = [1, ids.length];
    const feeds: Record<string, Tensor> = {
      input_ids: new Tensor('int64', BigInt64Array.from(ids, BigInt), dims),
      attention_mask: new Tensor('int64', new BigInt64Array(ids.length).fill(1n), dims),
    };
    if (typed) feeds.token_type_ids = new Tensor('int64', new BigInt64Array(ids.length), dims);
    const result = await session.run(feeds);
    const hidden = result[output];
    if (hidden?.type !== 'float32' || !(hidden.data instanceof Float32Array)) {
      throw new EmbedderFileError(`the embedding model's ${output} is not float32`);
    }
    const [batch, tokens, width] = hidden.dims;
    if (batch !== 1 || tokens !== ids.length || width === undefined || width < 1) {
      throw new EmbedderFileError(
        `the embedding model's ${output} has shape [${hidden.dims.join(', ')}]`,
      );
    }
    // Every token is real (no padding in a batch of one), so the masked mean is the plain mean.
    const pooled = new Float32Array(width);
    for (let t = 0; t < tokens; t += 1) {
      for (let d = 0; d < width; d += 1) {
        pooled[d] = (pooled[d] ?? 0) + (hidden.data[t * width + d] ?? 0);
      }
    }
    for (let d = 0; d < width; d += 1) pooled[d] = (pooled[d] ?? 0) / tokens;
    return normalize(pooled);
  }

  // One run up front proves the model works and tells its width before any request needs it.
  let dimensions: number;
  try {
    dimensions = (await run('')).length;
  } catch (err) {
    await session.release();
    if (err instanceof EmbedderFileError) throw err;
    throw new EmbedderFileError(`the embedding model failed its first run: ${String(err)}`);
  }
  return {
    model: `${config.name}@${config.modelSha256.slice(0, 12)}`,
    dimensions,
    async embed(text) {
      const v = await run(text);
      if (v.length !== dimensions) {
        throw new EmbedderFileError(`the embedding model answered ${String(v.length)} values`);
      }
      return v;
    },
    close: () => session.release(),
  };
}
