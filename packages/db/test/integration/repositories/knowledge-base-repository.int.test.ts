import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createKnowledgeBaseRepository,
  KB_EMBEDDING_DIMS,
  vectorLiteral,
  type Database,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const HOME = { workspaceId: 'ws_default' };
let db: TestDatabase;
let kysely: Kysely<Database>;

/** A vector pointing mostly along axis `a`, leaning a little toward axis `b`. */
function vec(a: number, b = a, lean = 0): number[] {
  const v = new Array<number>(KB_EMBEDDING_DIMS).fill(0);
  v[a] = 1;
  v[b] = (v[b] ?? 0) + lean;
  return v;
}

/** A seeded generator, so the crowding test builds the same graph every run. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const doc = (title: string, ...embeddings: number[][]) => ({
  title,
  source: `${title}.md`,
  bytes: 100,
  chunks: embeddings.map((embedding, i) => ({ text: `${title} part ${String(i)}`, embedding })),
});

beforeAll(async () => {
  db = await createTestDatabase();
  kysely = createDb(db.pool);
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_kb', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_kb', 'org_kb', 'Other')`);
});
afterAll(async () => {
  await db.drop();
});

describe('knowledge base repository', () => {
  it('REQ-475: a base is created once per workspace name, and the tables are there on the pgvector image', async () => {
    const repo = createKnowledgeBaseRepository(kysely, HOME);
    expect(await repo.available()).toBe(true);
    const made = await repo.create('handbook', 'text-embedding-3-small', 'usr_1');
    expect(made).toMatchObject({
      name: 'handbook',
      embeddingModel: 'text-embedding-3-small',
      createdBy: 'usr_1',
    });
    expect(await repo.create('handbook', 'other-model', null)).toBeNull();
    // The same name in another workspace is a different base.
    const other = createKnowledgeBaseRepository(kysely, { workspaceId: 'ws_kb' });
    expect(await other.create('handbook', 'other-model', null)).not.toBeNull();
    expect((await repo.get('handbook'))?.embeddingModel).toBe('text-embedding-3-small');
    expect((await other.get('handbook'))?.embeddingModel).toBe('other-model');
    expect(await repo.get('missing')).toBeNull();
    expect((await repo.list(10)).map((b) => b.name)).toContain('handbook');
    await expect(repo.create('Bad Name', 'm', null)).rejects.toThrow(/check constraint/);
  });

  it('REQ-475: nearest returns the k closest chunks of one base, nearest first, with their document', async () => {
    const repo = createKnowledgeBaseRepository(kysely, HOME);
    await repo.create('faq', 'm', null);
    await repo.create('faq-other', 'm', null);
    const other = createKnowledgeBaseRepository(kysely, { workspaceId: 'ws_kb' });
    await other.create('faq', 'm', null);
    const stored = await kysely
      .transaction()
      .execute((trx) =>
        createKnowledgeBaseRepository(trx, HOME).addDocument(
          'faq',
          doc('refunds', vec(0), vec(0, 1, 0.5), vec(1)),
          'usr_1',
        ),
      );
    expect(stored).toMatchObject({
      title: 'refunds',
      source: 'refunds.md',
      chunkCount: 3,
      createdBy: 'usr_1',
    });
    // Exact matches in another base and another workspace must not leak in.
    await repo.addDocument('faq-other', doc('decoy', vec(0)), null);
    await other.addDocument('faq', doc('elsewhere', vec(0)), null);

    const hits = await kysely
      .transaction()
      .execute((trx) => createKnowledgeBaseRepository(trx, HOME).nearest('faq', vec(0), 2));
    expect(hits.map((h) => [h.title, h.seq])).toEqual([
      ['refunds', 0],
      ['refunds', 1],
    ]);
    expect(hits[0]?.distance).toBeCloseTo(0, 6);
    expect(hits[1]?.distance).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({
      documentId: stored.id,
      text: 'refunds part 0',
      source: 'refunds.md',
    });
    expect(await repo.nearest('missing', vec(0), 5)).toEqual([]);
  });

  it('REQ-475: a base keeps its k results when other bases crowd the index around the query', async () => {
    const repo = createKnowledgeBaseRepository(kysely, HOME);
    await repo.create('crowd', 'm', null);
    await repo.create('small', 'm', null);
    // Dense vectors, as models produce: 120 crowd chunks close around the query and the small
    // base's 3 further out, past the default ef_search of 40.
    const rand = seeded(42);
    const centre = Array.from({ length: KB_EMBEDDING_DIMS }, () => rand() - 0.5);
    const around = (spread: number) => centre.map((x) => x + spread * (rand() - 0.5));
    await repo.addDocument(
      'crowd',
      doc('crowd', ...Array.from({ length: 120 }, () => around(0.2))),
      null,
    );
    await repo.addDocument('small', doc('small', around(1.5), around(1.5), around(1.5)), null);
    const query = vectorLiteral(centre);
    // Inside a transaction that rolls back: without the btree on the base the planner must walk
    // the HNSW index, the path a large table takes.
    const rollback = new Error('rollback');
    let hits: Awaited<ReturnType<ReturnType<typeof createKnowledgeBaseRepository>['nearest']>> = [];
    let withoutIterative = -1;
    await expect(
      kysely.transaction().execute(async (trx) => {
        await sql`DROP INDEX kb_chunks_by_base`.execute(trx);
        await sql`SET LOCAL enable_seqscan = off`.execute(trx);
        const plan = await sql<{ 'QUERY PLAN': string }>`
          EXPLAIN SELECT seq FROM kb_chunks WHERE workspace_id = 'ws_default' AND kb_name = 'small'
           ORDER BY embedding <=> ${query}::vector LIMIT 3`.execute(trx);
        expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/kb_chunks_embedding/);
        // The same walk with iterative scans off loses the small base's chunks to the crowd.
        await sql`SET LOCAL hnsw.iterative_scan = off`.execute(trx);
        const plain = await sql<{ seq: number }>`
          SELECT seq FROM kb_chunks WHERE workspace_id = 'ws_default' AND kb_name = 'small'
           ORDER BY embedding <=> ${query}::vector LIMIT 3`.execute(trx);
        withoutIterative = plain.rows.length;
        hits = await createKnowledgeBaseRepository(trx, HOME).nearest('small', centre, 3);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(withoutIterative).toBeLessThan(3);
    expect(hits.map((h) => h.text).sort()).toEqual([
      'small part 0',
      'small part 1',
      'small part 2',
    ]);
    const distances = hits.map((h) => h.distance);
    expect(distances).toEqual([...distances].sort((x, y) => x - y));
  });

  it('REQ-475: removing a document or a base removes its chunks, and a chunk cannot point at another base', async () => {
    const repo = createKnowledgeBaseRepository(kysely, HOME);
    await repo.create('temp', 'm', null);
    await repo.create('temp-b', 'm', null);
    const a = await repo.addDocument('temp', doc('a', vec(5)), null);
    const b = await repo.addDocument('temp', doc('b', vec(6)), null);
    expect((await repo.documents('temp', 10)).map((d) => d.title)).toEqual(['b', 'a']);
    await expect(
      db.pool.query(
        `INSERT INTO kb_chunks (workspace_id, kb_name, document_id, seq, text, embedding)
         VALUES ('ws_default', 'temp-b', $1, 5, 'x', $2::vector)`,
        [a.id, vectorLiteral(vec(5))],
      ),
    ).rejects.toThrow(/foreign key/);

    expect(await repo.removeDocument('temp', a.id)).toBe(true);
    expect(await repo.removeDocument('temp', a.id)).toBe(false);
    expect(await repo.removeDocument('temp-b', b.id)).toBe(false);
    const count = async () =>
      (
        await db.pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM kb_chunks WHERE kb_name = 'temp'`,
        )
      ).rows[0]?.n;
    expect(await count()).toBe('1');
    expect(await repo.remove('temp')).toBe(true);
    expect(await repo.remove('temp')).toBe(false);
    expect(await count()).toBe('0');
    expect(await repo.documents('temp', 10)).toEqual([]);
  });

  it('REQ-475: a bad k, an empty document and a malformed document id are refused or ignored before SQL', async () => {
    const repo = createKnowledgeBaseRepository(kysely, HOME);
    for (const k of [0, 101, 1.5, Number.NaN])
      await expect(repo.nearest('faq', vec(0), k)).rejects.toThrow(
        /k must be a whole number from 1 to 100/,
      );
    await expect(repo.addDocument('faq', doc('empty'), null)).rejects.toThrow(/at least one chunk/);
    expect(await repo.removeDocument('faq', 'abc')).toBe(false);
    expect(await repo.removeDocument('faq', '0')).toBe(false);
  });

  it('REQ-475: a vector of the wrong size, a non-finite value or all zeros is refused before it reaches SQL', () => {
    expect(() => vectorLiteral([1, 2, 3])).toThrow(/3 dimensions, not 1536/);
    const bad = vec(0);
    bad[7] = Number.NaN;
    expect(() => vectorLiteral(bad)).toThrow(/non-finite/);
    bad[7] = Number.POSITIVE_INFINITY;
    expect(() => vectorLiteral(bad)).toThrow(/non-finite/);
    expect(() => vectorLiteral(new Array<number>(KB_EMBEDDING_DIMS).fill(0))).toThrow(/all zeros/);
    expect(vectorLiteral(vec(0)).startsWith('[1,0,0')).toBe(true);
  });

  it('REQ-475: a role that may not create the extension migrates past the knowledge base tables with a notice', async () => {
    const empty = await createTestDatabase({ empty: true });
    const client = await empty.pool.connect();
    const role = `kb_no_super_${randomUUID().replaceAll('-', '')}`;
    try {
      const notices: string[] = [];
      client.on('notice', (n) => notices.push(n.message ?? ''));
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`SET ROLE ${role}`);
      const file = await readFile(
        new URL('../../../migrations/0096_knowledge_bases.sql', import.meta.url),
        'utf8',
      );
      await client.query(file.replace('-- Up Migration', ''));
      expect(notices.join('\n')).toMatch(/may not create the vector extension/);
      const left = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_class WHERE relname IN ('knowledge_bases', 'kb_documents', 'kb_chunks')`,
      );
      expect(left.rows[0]?.n).toBe('0');
      await client.query('RESET ROLE');
      const none = createDb(empty.pool);
      expect(await createKnowledgeBaseRepository(none, HOME).available()).toBe(false);
    } finally {
      await client.query('RESET ROLE');
      await client.query(`DROP ROLE IF EXISTS ${role}`);
      client.release();
      await empty.drop();
    }
  });
});
