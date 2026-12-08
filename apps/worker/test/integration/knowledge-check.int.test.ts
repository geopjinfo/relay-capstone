import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { knowledgeTablesProblem } from '../../src/compose.js';

// REQ-475 part three, D-1665: with RELAY_KNOWLEDGE_BASE on, the worker checks the tables before it
// composes, so a worker that would refuse never announces retrieve_step or claims a run.
let withTables: TestDatabase;
let without: TestDatabase;

const database = (url: string) => ({
  connectionString: url,
  max: 2,
  applicationName: 'relay-worker:test',
  statementTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 15_000,
});

beforeAll(async () => {
  [withTables, without] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  // As on a server where migration 0096 found no pgvector and skipped the tables.
  await without.pool.query('DROP TABLE kb_chunks, kb_documents, knowledge_bases');
});
afterAll(async () => {
  await Promise.all([withTables.drop(), without.drop()]);
});

describe('worker knowledge table check (REQ-475)', () => {
  it('REQ-475: a worker starts when the tables exist and refuses, naming why, when they are missing', async () => {
    expect(await knowledgeTablesProblem({ database: database(withTables.url) })).toBeNull();
    expect(await knowledgeTablesProblem({ database: database(without.url) })).toMatch(
      /knowledge base tables are missing/,
    );
  });

  it('REQ-475: a database it cannot reach is reported as a failed check, with the error, not as missing tables', async () => {
    const problem = await knowledgeTablesProblem({
      database: database('postgres://nobody:nothing@127.0.0.1:1/relay'),
    });
    expect(problem).toMatch(/could not be checked: .+/);
    expect(problem).not.toMatch(/missing/);
  });
});
