import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SemanticEntry, SemanticScope } from '../../src/domain/cache/semantic.js';
import {
  createSemanticCacheRepository,
  type SemanticCacheRepository,
} from '../../src/repositories/semantic-cache-repository.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let repo: SemanticCacheRepository;
let k1: string;
let k2: string;

beforeAll(async () => {
  db = await createPrismDb();
  repo = createSemanticCacheRepository(db.pool);
  k1 = (await db.seedKey('pk_semantic_one_' + 'a'.repeat(32))).id;
  k2 = (await db.seedKey('pk_semantic_two_' + 'b'.repeat(32))).id;
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const hex = (c: string) => c.repeat(64);
const scope = (keyId: string, scopeHash = hex('1'), embedModel = 'minilm@abc'): SemanticScope => ({
  keyId,
  scopeHash,
  embedModel,
});
const entry = (promptHash: string, content: string, v = [0.6, 0.8, 0]): SemanticEntry => ({
  promptHash,
  embedding: Float32Array.from(v),
  provider: 'alpha',
  model: 'alpha-small',
  body: { choices: [{ index: 0, message: { role: 'assistant', content } }] },
  promptTokens: 9,
  completionTokens: 3,
});

describe('REQ-524: semantic cache repository', () => {
  it('REQ-524: returns an entry to its own key, scope and model only; another key never sees it', async () => {
    const s = scope(k1, hex('2'));
    await repo.put(s, entry(hex('a'), 'mine'), 60_000);
    expect(await repo.exact(s, hex('a'))).toEqual(entry(hex('a'), 'mine'));
    const vectors = await repo.vectors(s, 10);
    expect(vectors.map((v) => v.embedding)).toEqual([entry(hex('a'), 'x').embedding]);
    const id = vectors[0]?.id ?? '';
    expect(id).toMatch(/^\d+$/);
    expect(await repo.entry(s, id)).toEqual(entry(hex('a'), 'mine'));
    // Same scope hash, prompt and row id under another key, another scope or another model: nothing.
    for (const other of [
      scope(k2, hex('2')),
      scope(k1, hex('3')),
      scope(k1, hex('2'), 'other@x'),
    ]) {
      expect(await repo.exact(other, hex('a'))).toBeUndefined();
      expect(await repo.vectors(other, 10)).toEqual([]);
      expect(await repo.entry(other, id)).toBeUndefined();
    }
  });

  it('REQ-524: a put for the same prompt replaces the entry; another key may store its own', async () => {
    const s = scope(k1, hex('4'));
    await repo.put(s, entry(hex('b'), 'first'), 60_000);
    await repo.put(s, entry(hex('b'), 'second', [1, 0, 0]), 60_000);
    await repo.put(scope(k2, hex('4')), entry(hex('b'), 'theirs'), 60_000);
    expect(await repo.exact(s, hex('b'))).toEqual(entry(hex('b'), 'second', [1, 0, 0]));
    expect(await repo.vectors(s, 10)).toHaveLength(1);
    expect((await repo.exact(scope(k2, hex('4')), hex('b')))?.body).toEqual(
      entry(hex('b'), 'theirs').body,
    );
  });

  it('REQ-524: vectors come newest first up to the limit, and the exact prompt is found even past it', async () => {
    const s = scope(k1, hex('5'));
    for (const [h, c] of [
      ['c', 'oldest'],
      ['d', 'middle'],
      ['e', 'newest'],
    ] as const) {
      await repo.put(s, entry(hex(h), c), 60_000);
    }
    const vectors = await repo.vectors(s, 2);
    expect(vectors).toHaveLength(2);
    const bodies = await Promise.all(vectors.map((v) => repo.entry(s, v.id)));
    expect(bodies.map((e) => e?.promptHash)).toEqual([hex('e'), hex('d')]);
    expect((await repo.exact(s, hex('c')))?.promptHash).toBe(hex('c'));
  });

  it('REQ-524: keeps vectors as stored, within float32', async () => {
    const s = scope(k1, hex('6'));
    const v = [0.123456789, -0.987654321, 1e-7, 0];
    await repo.put(s, entry(hex('f'), 'v', v), 60_000);
    const [got] = await repo.vectors(s, 1);
    expect(Array.from(got?.embedding ?? [])).toEqual(Array.from(Float32Array.from(v)));
  });

  it('REQ-524: expired entries are never served and the purge deletes them in batches', async () => {
    const s = scope(k1, hex('7'));
    await repo.put(s, entry(hex('1'), 'gone'), 60_000);
    await repo.put(s, entry(hex('2'), 'gone too'), 60_000);
    await repo.put(s, entry(hex('3'), 'live'), 60_000);
    await db.pool.query(
      `UPDATE prism.semantic_cache SET expires_at = now() - interval '1 second'
       WHERE scope_hash = $1 AND prompt_hash <> $2`,
      [hex('7'), hex('3')],
    );
    expect(await repo.exact(s, hex('1'))).toBeUndefined();
    const live = await repo.vectors(s, 10);
    expect(live).toHaveLength(1);
    expect((await repo.entry(s, live[0]?.id ?? ''))?.promptHash).toBe(hex('3'));
    const expired = await db.pool.query<{ id: string }>(
      `SELECT id::text AS id FROM prism.semantic_cache WHERE scope_hash = $1 AND prompt_hash = $2`,
      [hex('7'), hex('1')],
    );
    expect(await repo.entry(s, expired.rows[0]?.id ?? '')).toBeUndefined();
    expect(await repo.purge(1)).toBe(1);
    expect(await repo.purge(10)).toBe(1);
    expect(await repo.purge(10)).toBe(0);
  });

  it('REQ-524: the table refuses a malformed hash, an empty or nested vector, and an unknown key', async () => {
    const bad: [SemanticScope, SemanticEntry][] = [
      [scope(k1, 'not-a-hash'), entry(hex('a'), 'x')],
      [scope(k1), entry('short', 'x')],
      [scope(k1), entry(hex('a'), 'x', [])],
      [scope('no-such-key'), entry(hex('a'), 'x')],
    ];
    for (const [s, e] of bad) await expect(repo.put(s, e, 60_000)).rejects.toThrow();
    await expect(
      db.pool.query(
        `INSERT INTO prism.semantic_cache (key_id, scope_hash, embed_model, prompt_hash, embedding,
           provider, model, body, expires_at)
         VALUES ($1, $2, 'm', $2, '{{1,2},{3,4}}'::real[], 'p', 'm', '{}', now())`,
        [k1, hex('9')],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
