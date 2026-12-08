import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  KbDocument,
  KbDocumentList,
  KnowledgeBase,
  KnowledgeBaseList,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createKnowledgeBaseRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { createMockEmbedder, mockEmbed, UpstreamError, type Embedder } from '@relay/engine';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-475 part two, D-1664: knowledge bases at /knowledge-bases; uploads chunked and embedded
// before one transaction stores them.

let prod: ApiHarness;
let noFlag: ApiHarness;
let graded: ApiHarness;
let editor: Record<string, string>;
let editorId: string;
let viewer: Record<string, string>;

/** What the embedder does next: the mock's vectors, a provider error, or a timeout. */
let mode: 'mock' | 'upstream' | 'timeout' | 'crash' | 'unusable' = 'mock';
/** Runs while the upload is embedding, outside any transaction, like a second request would. */
let during: (() => Promise<void>) | null = null;
const mock = createMockEmbedder();
const embedder: Embedder = {
  model: mock.model,
  async embed(texts, signal) {
    if (during !== null) await during();
    if (mode === 'unusable') return texts.map(() => Array.from({ length: 1536 }, () => Number.NaN));
    if (mode === 'upstream')
      return Promise.reject(new UpstreamError('upstream_http', 'transient', 'provider said 503'));
    if (mode === 'timeout')
      return Promise.reject(new DOMException('The operation was aborted', 'TimeoutError'));
    if (mode === 'crash') return Promise.reject(new TypeError('bug'));
    return mock.embed(texts, signal);
  },
};

async function member(h: ApiHarness, role: WorkspaceRole) {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `kb-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return {
    userId: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

beforeAll(async () => {
  [prod, noFlag, graded] = await Promise.all([
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_KNOWLEDGE_BASE: 'true' },
      embedder,
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } }),
    startApi(),
  ]);
  const e = await member(prod, 'editor');
  editor = e.headers;
  editorId = e.userId;
  viewer = (await member(prod, 'viewer')).headers;
});
afterAll(async () => {
  await Promise.all([prod.close(), noFlag.close(), graded.close()]);
});

const create = (name: string, headers = editor, h = prod) =>
  h.app.inject({ method: 'POST', url: '/knowledge-bases', headers, payload: { name } });
const upload = (name: string, payload: object, headers = editor) =>
  prod.app.inject({ method: 'POST', url: `/knowledge-bases/${name}/documents`, headers, payload });
const get = (url: string, headers = viewer, h = prod) =>
  h.app.inject({ method: 'GET', url, headers });
const chunkCount = async (name: string) =>
  (
    await prod.tdb.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM kb_chunks WHERE workspace_id = 'ws_default' AND kb_name = $1`,
      [name],
    )
  ).rows[0]?.n;

const HANDBOOK = [
  'Refunds. A refund reaches the customer within five business days of approval.',
  'Shipping. Orders ship from Rotterdam; delivery to Canada takes ten days.',
  'Returns. Items can be returned within thirty days in their original packaging.',
].join('\n\n');

describe('knowledge bases (REQ-475)', () => {
  it('REQ-475: an editor makes a base with the configured model and a viewer lists and reads it; a taken name is 409', async () => {
    const res = await create('handbook');
    expect(res.statusCode, res.body).toBe(201);
    expect(KnowledgeBase.parse(res.json())).toMatchObject({
      name: 'handbook',
      embedding_model: mock.model,
      created_by: editorId,
    });
    const list = KnowledgeBaseList.parse((await get('/knowledge-bases')).json());
    expect(list.knowledge_bases.map((b) => b.name)).toContain('handbook');
    expect((await get('/knowledge-bases/handbook')).statusCode).toBe(200);
    const again = await create('handbook');
    expect(again.statusCode).toBe(409);
    expect(ErrorBody.parse(again.json()).error.code).toBe('knowledge_base_exists');
  });

  it('REQ-475: an upload is chunked, embedded and stored whole, and a search finds the passage sharing the words', async () => {
    await create('policies');
    const res = await upload('policies', {
      title: 'Handbook',
      source: 'handbook.md',
      text: HANDBOOK,
    });
    expect(res.statusCode, res.body).toBe(201);
    const doc = KbDocument.parse(res.json());
    expect(doc).toMatchObject({
      title: 'Handbook',
      source: 'handbook.md',
      bytes: Buffer.byteLength(HANDBOOK),
      chunk_count: 1,
      created_by: editorId,
    });
    expect(await chunkCount('policies')).toBe('1');
    const listed = KbDocumentList.parse((await get('/knowledge-bases/policies/documents')).json());
    expect(listed.documents.map((d) => d.id)).toEqual([doc.id]);
    // The stored vector is the embedder's: the nearest chunk to the same text is at distance 0.
    const hits = await createKnowledgeBaseRepository(prod.db, DEFAULT_SCOPE).nearest(
      'policies',
      mockEmbed(HANDBOOK.slice(0, 3200)),
      1,
    );
    expect(hits[0]?.distance).toBeCloseTo(0, 6);
  });

  it('REQ-475: a long document makes several overlapping chunks', async () => {
    await create('long');
    const text = Array.from(
      { length: 40 },
      (_, i) => `Section ${String(i)}. ${'Relay keeps every run durable. '.repeat(12)}`,
    ).join('\n\n');
    const res = await upload('long', { title: 'Long', text });
    expect(res.statusCode, res.body).toBe(201);
    const doc = KbDocument.parse(res.json());
    expect(doc.chunk_count).toBeGreaterThan(3);
    expect(doc.source).toBeNull();
    expect(await chunkCount('long')).toBe(String(doc.chunk_count));
  });

  it('REQ-475: a provider failure or timeout is 502 embedding_upstream_failed and stores nothing; any other error is a 500', async () => {
    await create('flaky');
    try {
      for (const m of ['upstream', 'timeout', 'unusable'] as const) {
        mode = m;
        const res = await upload('flaky', { title: 'T', text: HANDBOOK });
        expect(res.statusCode, res.body).toBe(502);
        const body = ErrorBody.parse(res.json());
        expect(body.error.code).toBe('embedding_upstream_failed');
        // The provider's own words stay in the api log, never in the response.
        expect(body.error.message).not.toMatch(/provider said/);
      }
      mode = 'crash';
      expect((await upload('flaky', { title: 'T', text: HANDBOOK })).statusCode).toBe(500);
    } finally {
      mode = 'mock';
    }
    expect(await chunkCount('flaky')).toBe('0');
    const docs = KbDocumentList.parse((await get('/knowledge-bases/flaky/documents')).json());
    expect(docs.documents).toEqual([]);
  });

  it('REQ-475: a base made with another embedding model refuses uploads with 409 embedding_model_mismatch', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO knowledge_bases (workspace_id, name, embedding_model) VALUES ('ws_default', 'old-model', 'text-embedding-ada-002')`,
    );
    const res = await upload('old-model', { title: 'T', text: 'hello' });
    expect(res.statusCode).toBe(409);
    expect(ErrorBody.parse(res.json()).error.message).toMatch(/text-embedding-ada-002/);
  });

  it('REQ-475: blank text, NUL, text over 1 MiB, a bad name and unknown fields are 400; an unknown base is 404', async () => {
    await create('strict');
    for (const payload of [
      { title: 'T', text: '   ' },
      { title: 'T', text: 'a\u0000b' },
      { title: 'T', text: 'lone \ud800 surrogate' },
      { title: 'T\udc00', text: 'ok' },
      { title: 'T', text: 'x'.repeat(1024 * 1024 + 1) },
      { title: '', text: 'ok' },
      { title: 'T', text: 'ok', extra: 1 },
    ]) {
      const res = await upload('strict', payload);
      expect(res.statusCode, JSON.stringify(payload).slice(0, 40)).toBe(400);
    }
    expect((await create('Bad Name')).statusCode).toBe(400);
    expect((await upload('nobody', { title: 'T', text: 'ok' })).statusCode).toBe(404);
    expect((await get('/knowledge-bases/nobody')).statusCode).toBe(404);
    expect((await get('/knowledge-bases/nobody/documents')).statusCode).toBe(404);
    expect(await chunkCount('strict')).toBe('0');
  });

  it('REQ-475: removing a document or a base removes its chunks; removing again is 404', async () => {
    await create('temp');
    const a = KbDocument.parse((await upload('temp', { title: 'A', text: 'alpha' })).json());
    KbDocument.parse((await upload('temp', { title: 'B', text: 'beta' })).json());
    const del = await prod.app.inject({
      method: 'DELETE',
      url: `/knowledge-bases/temp/documents/${a.id}`,
      headers: editor,
    });
    expect(del.statusCode, del.body).toBe(200);
    expect(KbDocumentList.parse(del.json()).documents.map((d) => d.title)).toEqual(['B']);
    expect(await chunkCount('temp')).toBe('1');
    const again = await prod.app.inject({
      method: 'DELETE',
      url: `/knowledge-bases/temp/documents/${a.id}`,
      headers: editor,
    });
    expect(again.statusCode).toBe(404);
    const drop = await prod.app.inject({
      method: 'DELETE',
      url: '/knowledge-bases/temp',
      headers: editor,
    });
    expect(drop.statusCode).toBe(200);
    expect(KnowledgeBase.parse(drop.json()).name).toBe('temp');
    expect(await chunkCount('temp')).toBe('0');
    expect(
      (await prod.app.inject({ method: 'DELETE', url: '/knowledge-bases/temp', headers: editor }))
        .statusCode,
    ).toBe(404);
  });

  it('REQ-475: viewers read but only editors make, fill and empty bases', async () => {
    await create('guarded');
    expect((await create('by-viewer', viewer)).statusCode).toBe(403);
    expect((await upload('guarded', { title: 'T', text: 'x' }, viewer)).statusCode).toBe(403);
    expect(
      (
        await prod.app.inject({
          method: 'DELETE',
          url: '/knowledge-bases/guarded',
          headers: viewer,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('REQ-475: each change is an audit event naming the base, never the text', async () => {
    await create('audited');
    const doc = KbDocument.parse(
      (await upload('audited', { title: 'Secret plan', text: 'the launch code is 1234' })).json(),
    );
    await prod.app.inject({
      method: 'DELETE',
      url: `/knowledge-bases/audited/documents/${doc.id}`,
      headers: editor,
    });
    await prod.app.inject({ method: 'DELETE', url: '/knowledge-bases/audited', headers: editor });
    const rows = await prod.tdb.pool.query<{ action: string; actor_id: string; summary: unknown }>(
      `SELECT action, actor_id, summary FROM audit_events
        WHERE target_type = 'knowledge_base' AND target_id = 'audited' ORDER BY id`,
    );
    expect(rows.rows.map((r) => r.action)).toEqual([
      'knowledge_base_created',
      'knowledge_base_document_added',
      'knowledge_base_document_deleted',
      'knowledge_base_deleted',
    ]);
    expect(rows.rows.every((r) => r.actor_id === editorId)).toBe(true);
    expect(JSON.stringify(rows.rows)).not.toMatch(/launch code/);
  });

  it('REQ-475: with the flag off, and under graded, the routes do not exist', async () => {
    for (const h of [noFlag, graded]) {
      expect((await get('/knowledge-bases', {}, h)).statusCode).toBe(404);
      expect((await create('x', {}, h)).statusCode).toBe(404);
    }
  });

  it('REQ-475: a body past the upload limit is 413 before anything is read', async () => {
    await create('huge');
    const res = await prod.app.inject({
      method: 'POST',
      url: '/knowledge-bases/huge/documents',
      headers: { ...editor, 'content-type': 'application/json' },
      payload: JSON.stringify({ title: 'T', text: 'x'.repeat(7 * 1024 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
    expect(await chunkCount('huge')).toBe('0');
  });

  it('REQ-475: documents list newest first', async () => {
    await create('ordered');
    const titles = ['first', 'second', 'third'];
    for (const title of titles) await upload('ordered', { title, text: `${title} text` });
    const listed = KbDocumentList.parse((await get('/knowledge-bases/ordered/documents')).json());
    expect(listed.documents.map((d) => d.title)).toEqual([...titles].reverse());
  });

  it('REQ-475: across several uploaded passages the nearest chunk is the one sharing the query words', async () => {
    await create('ranked');
    const passages = HANDBOOK.split('\n\n');
    for (const [i, text] of passages.entries())
      await upload('ranked', { title: `P${String(i)}`, text });
    const repo = createKnowledgeBaseRepository(prod.db, DEFAULT_SCOPE);
    const hits = await repo.nearest(
      'ranked',
      mockEmbed('how long does shipping delivery to canada take'),
      3,
    );
    expect(hits).toHaveLength(3);
    expect(hits[0]?.text).toMatch(/^Shipping/);
    const refund = await repo.nearest(
      'ranked',
      mockEmbed('when does a refund reach the customer'),
      1,
    );
    expect(refund[0]?.text).toMatch(/^Refunds/);
  });

  it('REQ-475: a base removed, or removed and made again, while the upload embedded is 404 and stores nothing', async () => {
    const drop = () =>
      prod.app.inject({ method: 'DELETE', url: '/knowledge-bases/moving', headers: editor });
    try {
      await create('moving');
      during = async () => {
        during = null;
        await drop();
      };
      const gone = await upload('moving', { title: 'T', text: HANDBOOK });
      expect(gone.statusCode, gone.body).toBe(404);

      await create('moving');
      during = async () => {
        during = null;
        await drop();
        await create('moving');
      };
      const remade = await upload('moving', { title: 'T', text: HANDBOOK });
      expect(remade.statusCode, remade.body).toBe(404);
      expect(ErrorBody.parse(remade.json()).error.message).toMatch(/removed while/);
      expect(await chunkCount('moving')).toBe('0');
      const docs = KbDocumentList.parse((await get('/knowledge-bases/moving/documents')).json());
      expect(docs.documents).toEqual([]);
    } finally {
      during = null;
    }
  });

  it('REQ-475: a workspace holds at most 50 bases; the 51st is 409 knowledge_base_limit_reached', async () => {
    const { rows } = await prod.tdb.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM knowledge_bases WHERE workspace_id = 'ws_default'`,
    );
    const fill = 50 - Number(rows[0]?.n);
    await prod.tdb.pool.query(
      `INSERT INTO knowledge_bases (workspace_id, name, embedding_model)
       SELECT 'ws_default', 'fill-' || g, $1 FROM generate_series(1, $2::int) g`,
      [mock.model, fill],
    );
    try {
      const res = await create('one-too-many');
      expect(res.statusCode, res.body).toBe(409);
      expect(ErrorBody.parse(res.json()).error.code).toBe('knowledge_base_limit_reached');
    } finally {
      await prod.tdb.pool.query(
        `DELETE FROM knowledge_bases WHERE workspace_id = 'ws_default' AND name LIKE 'fill-%'`,
      );
    }
  });
});
