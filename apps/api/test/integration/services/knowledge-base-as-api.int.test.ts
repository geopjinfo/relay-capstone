import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditRepository,
  createDb,
  createKnowledgeBaseRepository,
  createPool,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { createMockEmbedder, type Embedder } from '@relay/engine';
import { CLI_SOURCE } from '../../../src/lib/audit-source.js';
import { createKnowledgeBaseService } from '../../../src/services/knowledge-base-service.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-475 on the api's own login: relay_api has no UPDATE on knowledge_bases, so the upload
// path can't row-lock the base (every FOR ... lock needs UPDATE). Other KB tests log in as the
// owner and never see that.

const API_LOGIN = `relay_api_kb_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
let db: TestDatabase;
let apiPool: pg.Pool;
/** Runs while the upload embeds, outside its transaction, like a second request would. */
let during: (() => Promise<void>) | null = null;
const mock = createMockEmbedder();
const embedder: Embedder = {
  model: mock.model,
  async embed(texts, signal) {
    if (during !== null) await during();
    return mock.embed(texts, signal);
  },
};

function service() {
  const kdb = createDb(apiPool);
  return createKnowledgeBaseService({
    uow: createUnitOfWork(
      kdb,
      (ex) => ({
        knowledgeBases: createKnowledgeBaseRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }),
        audit: createAuditRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }),
      }),
      { workspaceId: DEFAULT_WORKSPACE_ID },
    ),
    embedder,
  });
}

const upload = { title: 'Refunds', source: 'refunds.md', text: 'Refunds take five days.' };

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 3,
      applicationName: 'relay-api:kb-test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('knowledge base uploads as relay_api', () => {
  it('REQ-475: the api login can upload a document into a base it made', async () => {
    const kb = service();
    expect((await kb.create('handbook', CLI_SOURCE)).ok).toBe(true);
    const stored = await kb.upload('handbook', upload, CLI_SOURCE);
    expect(stored.ok, JSON.stringify(stored)).toBe(true);
    const docs = await kb.documents('handbook');
    expect(docs.ok && docs.value.map((d) => d.title)).toEqual(['Refunds']);
  });

  it('REQ-475: a base removed, or removed and made again, while the document embedded refuses it', async () => {
    const kb = service();
    expect((await kb.create('gone', CLI_SOURCE)).ok).toBe(true);
    during = async () => {
      expect((await kb.remove('gone', CLI_SOURCE)).ok).toBe(true);
    };
    const removed = await kb.upload('gone', upload, CLI_SOURCE);
    expect(removed).toMatchObject({ ok: false, error: { code: 'not_found' } });

    expect((await kb.create('again', CLI_SOURCE)).ok).toBe(true);
    during = async () => {
      expect((await kb.remove('again', CLI_SOURCE)).ok).toBe(true);
      // created_at is per transaction; a new one makes the second base tell apart from the first.
      await new Promise((r) => setTimeout(r, 5));
      expect((await kb.create('again', CLI_SOURCE)).ok).toBe(true);
    };
    try {
      const remade = await kb.upload('again', upload, CLI_SOURCE);
      expect(remade).toMatchObject({ ok: false, error: { code: 'not_found' } });
    } finally {
      during = null;
    }
    // Nothing of either refused upload was kept.
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM kb_documents WHERE kb_name IN ('gone', 'again')`,
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });

  it('REQ-475: a base removed while an upload transaction is open waits for it, then takes the document with it', async () => {
    const kb = service();
    expect((await kb.create('held', CLI_SOURCE)).ok).toBe(true);
    const upload = await apiPool.connect();
    try {
      await upload.query('BEGIN');
      await upload.query(`SELECT set_config('relay.workspace_id', $1, true)`, [
        DEFAULT_WORKSPACE_ID,
      ]);
      // The insert's foreign key check is what holds the base; the upload takes no lock of its own.
      await upload.query(
        `INSERT INTO kb_documents (workspace_id, kb_name, title, bytes, chunk_count)
         VALUES ($1, 'held', 'Held', 4, 1)`,
        [DEFAULT_WORKSPACE_ID],
      );
      let removed = false;
      const remove = kb.remove('held', CLI_SOURCE).then((r) => {
        removed = r.ok;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(removed).toBe(false);
      await upload.query('COMMIT');
      await remove;
      expect(removed).toBe(true);
    } finally {
      upload.release();
    }
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM kb_documents WHERE kb_name = 'held'`,
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });
});
