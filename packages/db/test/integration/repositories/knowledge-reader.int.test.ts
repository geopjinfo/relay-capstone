import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseFailureError, mockEmbed } from '@relay/engine';
import {
  createDb,
  createKnowledgeBaseRepository,
  createKnowledgeReader,
  createPool,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-475 part three, D-1665: the worker searches knowledge bases as its own role, scoped to the
// run's workspace on every call.
let db: TestDatabase;
let workerPool: pg.Pool;
const LOGIN = `relay_worker_login_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
const HOME = 'ws_default';
const TEXTS = ['refunds take five days', 'shipping to canada takes ten days'];

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_kr', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_kr', 'org_kr', 'Other')`);
  const home = createKnowledgeBaseRepository(createDb(db.pool), { workspaceId: HOME });
  await home.create('handbook', 'relay-mock-embed-1536', null);
  await home.addDocument(
    'handbook',
    {
      title: 'Handbook',
      source: 'handbook.md',
      bytes: 60,
      chunks: TEXTS.map((text) => ({ text, embedding: mockEmbed(text) })),
    },
    null,
  );
  const other = createKnowledgeBaseRepository(createDb(db.pool), { workspaceId: 'ws_kr' });
  await other.create('secrets', 'relay-mock-embed-1536', null);
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`);
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  workerPool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await workerPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${LOGIN}`);
  await db.drop();
});

describe('worker knowledge reads (REQ-475 part three)', () => {
  it("REQ-475: the worker role reads a base's model only in the run's workspace, and searches it nearest first", async () => {
    const reader = createKnowledgeReader(createDb(workerPool), () => HOME);
    expect(await reader.available()).toBe(true);
    const ref = { workspaceId: HOME, knowledgeBase: 'handbook' };
    expect(await reader.model(ref)).toBe('relay-mock-embed-1536');
    expect(await reader.model({ workspaceId: HOME, knowledgeBase: 'secrets' })).toBeNull();
    expect(await reader.model({ workspaceId: 'ws_kr', knowledgeBase: 'handbook' })).toBeNull();
    const hits = await reader.nearest(ref, mockEmbed('shipping to canada'), 2);
    expect(hits.map((h) => [h.text, h.chunk, h.title, h.source])).toEqual([
      [TEXTS[1], 1, 'Handbook', 'handbook.md'],
      [TEXTS[0], 0, 'Handbook', 'handbook.md'],
    ]);
    expect(hits[0]?.distance).toBeLessThan(hits[1]?.distance ?? 0);
    expect(hits[0]?.documentId).toMatch(/^\d+$/);
    // Another workspace's base of the same name is never searched.
    expect(
      await reader.nearest({ workspaceId: 'ws_kr', knowledgeBase: 'handbook' }, mockEmbed('x'), 2),
    ).toEqual([]);
  });

  it('REQ-475: an unreachable database is a DatabaseFailureError, so the step hands its lease back', async () => {
    const dead = createPool(
      {
        connectionString: 'postgres://nobody:nothing@127.0.0.1:1/relay',
        max: 1,
        applicationName: 'relay-worker:test',
        statementTimeoutMs: 1_000,
        idleInTransactionTimeoutMs: 1_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const reader = createKnowledgeReader(createDb(dead));
      const ref = { workspaceId: HOME, knowledgeBase: 'handbook' };
      await expect(reader.model(ref)).rejects.toBeInstanceOf(DatabaseFailureError);
      await expect(reader.nearest(ref, mockEmbed('x'), 1)).rejects.toBeInstanceOf(
        DatabaseFailureError,
      );
    } finally {
      await dead.end();
    }
  });
});
