import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { sqlState } from '../errors.js';
import type { WorkspaceScope } from './tenancy.js';

const FOREIGN_KEY_VIOLATION = '23503';
const BASE_FOREIGN_KEY = 'kb_documents_workspace_id_kb_name_fkey';

function constraintOf(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'constraint' in err
    ? String(err.constraint)
    : undefined;
}

/** Every chunk and query vector has this many dimensions (REQ-475, D-1662). */
export const KB_EMBEDDING_DIMS = 1536;

export interface KnowledgeBase {
  readonly name: string;
  readonly embeddingModel: string;
  /** The user or key id; null for the demo token. */
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

export interface KbDocument {
  readonly id: string;
  readonly title: string;
  readonly source: string | null;
  readonly bytes: number;
  readonly chunkCount: number;
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

export interface NewKbDocument {
  readonly title: string;
  readonly source: string | null;
  readonly bytes: number;
  readonly chunks: readonly { readonly text: string; readonly embedding: readonly number[] }[];
}

/** A chunk near a query vector; distance is cosine distance, 0 for the same direction. */
export interface KbPassage {
  readonly documentId: string;
  readonly seq: number;
  readonly text: string;
  readonly title: string;
  readonly source: string | null;
  readonly distance: number;
}

export interface KnowledgeBaseRepository {
  /** False on a server without pgvector, where the migration skipped the tables. */
  available(): Promise<boolean>;
  /** The new base, or null when the name is taken. */
  create(name: string, embeddingModel: string, by: string | null): Promise<KnowledgeBase | null>;
  get(name: string): Promise<KnowledgeBase | null>;
  list(limit: number): Promise<KnowledgeBase[]>;
  /** Drops the base with its documents and chunks; false when there was none. */
  remove(name: string): Promise<boolean>;
  /** Stores a document and its chunks; run it in the caller's transaction so both land or none. */
  addDocument(kbName: string, doc: NewKbDocument, by: string | null): Promise<KbDocument>;
  /**
   * Stores a document into `base` only while it is still that base, not one removed and made
   * again under the same name since it was read. The insert's foreign key check key-share-locks
   * the base row until the transaction ends, so it can't be removed after this returns; null
   * when it was gone or replaced, and the caller must then roll back what was stored.
   */
  addDocumentToCurrent(
    base: Pick<KnowledgeBase, 'name' | 'createdAt'>,
    doc: NewKbDocument,
    by: string | null,
  ): Promise<KbDocument | null>;
  documents(kbName: string, limit: number): Promise<KbDocument[]>;
  removeDocument(kbName: string, id: string): Promise<boolean>;
  /**
   * The `k` (1 to 100) chunks of a base nearest to `query`, nearest first. It sets
   * hnsw.iterative_scan for its own transaction (opening one if the caller hasn't), so the index
   * keeps walking past other bases' chunks until it has k from this one, up to pgvector's
   * hnsw.max_scan_tuples.
   */
  nearest(kbName: string, query: readonly number[], k: number): Promise<KbPassage[]>;
}

/** pgvector's text form, refusing a vector of the wrong size, a non-finite value or all zeros. */
export function vectorLiteral(values: readonly number[]): string {
  if (values.length !== KB_EMBEDDING_DIMS)
    throw new Error(
      `an embedding has ${String(values.length)} dimensions, not ${String(KB_EMBEDDING_DIMS)}`,
    );
  let zero = true;
  for (const v of values) {
    if (!Number.isFinite(v)) throw new Error('an embedding holds a non-finite value');
    if (v !== 0) zero = false;
  }
  // Cosine distance to a zero vector is undefined, and the HNSW index leaves such rows out.
  if (zero) throw new Error('an embedding is all zeros');
  return `[${values.join(',')}]`;
}

const BASE = ['name', 'embedding_model', 'created_by', 'created_at'] as const;
const DOC = ['id', 'title', 'source', 'bytes', 'chunk_count', 'created_by', 'created_at'] as const;

const toBase = (r: {
  name: string;
  embedding_model: string;
  created_by: string | null;
  created_at: Date;
}): KnowledgeBase => ({
  name: r.name,
  embeddingModel: r.embedding_model,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

const toDoc = (r: {
  id: string;
  title: string;
  source: string | null;
  bytes: number;
  chunk_count: number;
  created_by: string | null;
  created_at: Date;
}): KbDocument => ({
  id: r.id,
  title: r.title,
  source: r.source,
  bytes: r.bytes,
  chunkCount: r.chunk_count,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

/** Knowledge bases in one workspace: the api manages them, the worker searches its run's. */
export function createKnowledgeBaseRepository(
  db: Kysely<Database>,
  // No default: the worker reads every workspace, so a missing scope must not mean ws_default.
  scope: WorkspaceScope,
): KnowledgeBaseRepository {
  const ws = scope.workspaceId;
  const repo: KnowledgeBaseRepository = {
    async available() {
      const row = await sql<{
        ok: boolean;
      }>`SELECT to_regclass('kb_chunks') IS NOT NULL AS ok`.execute(db);
      return row.rows[0]?.ok === true;
    },

    async create(name, embeddingModel, by) {
      const row = await db
        .insertInto('knowledge_bases')
        .values({ workspace_id: ws, name, embedding_model: embeddingModel, created_by: by })
        .onConflict((oc) => oc.columns(['workspace_id', 'name']).doNothing())
        .returning(BASE)
        .executeTakeFirst();
      return row === undefined ? null : toBase(row);
    },

    async get(name) {
      const row = await db
        .selectFrom('knowledge_bases')
        .select(BASE)
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      return row === undefined ? null : toBase(row);
    },

    async list(limit) {
      const rows = await db
        .selectFrom('knowledge_bases')
        .select(BASE)
        .where('workspace_id', '=', ws)
        .orderBy('name')
        .limit(limit)
        .execute();
      return rows.map(toBase);
    },

    async remove(name) {
      const res = await db
        .deleteFrom('knowledge_bases')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },

    async addDocument(kbName, doc, by) {
      if (doc.chunks.length === 0) throw new Error('a document needs at least one chunk');
      const literals = doc.chunks.map((c) => vectorLiteral(c.embedding));
      const row = await db
        .insertInto('kb_documents')
        .values({
          workspace_id: ws,
          kb_name: kbName,
          title: doc.title,
          source: doc.source,
          bytes: doc.bytes,
          chunk_count: doc.chunks.length,
          created_by: by,
        })
        .returning(DOC)
        .executeTakeFirstOrThrow();
      await db
        .insertInto('kb_chunks')
        .values(
          doc.chunks.map((c, seq) => ({
            workspace_id: ws,
            kb_name: kbName,
            document_id: row.id,
            seq,
            text: c.text,
            embedding: literals[seq] ?? '',
          })),
        )
        .execute();
      return toDoc(row);
    },

    async addDocumentToCurrent(base, doc, by) {
      // A row lock on the base would need UPDATE on knowledge_bases, which relay_api doesn't have
      // (D-2250); the foreign key check takes the same key-share lock as the table owner.
      let stored: KbDocument;
      try {
        stored = await repo.addDocument(base.name, doc, by);
      } catch (err) {
        // Only the base's key: a chunk pointing at the wrong document is a bug, not a removal.
        if (sqlState(err) === FOREIGN_KEY_VIOLATION && constraintOf(err) === BASE_FOREIGN_KEY)
          return null;
        throw err;
      }
      const now = await repo.get(base.name);
      return now?.createdAt.getTime() === base.createdAt.getTime() ? stored : null;
    },

    async documents(kbName, limit) {
      const rows = await db
        .selectFrom('kb_documents')
        .select(DOC)
        .where('workspace_id', '=', ws)
        .where('kb_name', '=', kbName)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .execute();
      return rows.map(toDoc);
    },

    async removeDocument(kbName, id) {
      if (!/^[1-9]\d{0,17}$/.test(id)) return false;
      const res = await db
        .deleteFrom('kb_documents')
        .where('workspace_id', '=', ws)
        .where('kb_name', '=', kbName)
        .where('id', '=', id)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },

    async nearest(kbName, query, k) {
      if (!Number.isInteger(k) || k < 1 || k > 100)
        throw new Error(`k must be a whole number from 1 to 100, not ${String(k)}`);
      const literal = vectorLiteral(query);
      const search = async (tx: Kysely<Database>) => {
        // Local to the transaction; relaxed order can return the k slightly out of order, so the
        // outer query sorts them again.
        await sql`SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)`.execute(tx);
        return sql<{
          document_id: string;
          seq: number;
          text: string;
          title: string;
          source: string | null;
          distance: number;
        }>`
          WITH near AS MATERIALIZED (
            SELECT c.document_id, c.seq, c.text, c.embedding <=> ${literal}::vector AS distance
              FROM kb_chunks c
             WHERE c.workspace_id = ${ws} AND c.kb_name = ${kbName}
             ORDER BY c.embedding <=> ${literal}::vector
             LIMIT ${k}
          )
          SELECT n.document_id, n.seq, n.text, d.title, d.source, n.distance
            FROM near n
            JOIN kb_documents d ON d.id = n.document_id
           ORDER BY n.distance, n.document_id, n.seq
        `.execute(tx);
      };
      const res = await (db.isTransaction ? search(db) : db.transaction().execute(search));
      return res.rows.map((r) => ({
        documentId: r.document_id,
        seq: r.seq,
        text: r.text,
        title: r.title,
        source: r.source,
        distance: r.distance,
      }));
    },
  };
  return repo;
}
