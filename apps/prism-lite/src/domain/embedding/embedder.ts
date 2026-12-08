/**
 * Turns text into a unit-length vector, so two texts compare by dot product (REQ-525). The
 * semantic cache (REQ-524) is the only caller; it never sees which model is behind the port.
 */
export interface Embedder {
  /** Names the model and its pinned file, so cached vectors from another model are never compared. */
  readonly model: string;
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array>;
  close(): Promise<void>;
}

/** Cosine similarity of two unit vectors of the same model. */
export function similarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new RangeError('vectors differ in length');
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

/** Scales a vector to unit length in place; an all-zero vector stays zero. */
export function normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.max(Math.sqrt(sum), 1e-12);
  for (let i = 0; i < v.length; i += 1) v[i] = (v[i] ?? 0) / norm;
  return v;
}
