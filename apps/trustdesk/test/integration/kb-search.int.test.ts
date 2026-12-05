import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { buildApp } from '../../src/app.js';
import { createKbController } from '../../src/controllers/kb-controller.js';
import { readDataset } from '../../src/data/dataset-files.js';
import { migrateTrustdesk } from '../../src/migrate.js';
import { seedDataset } from '../../src/repositories/seed-repository.js';
import { createKbRepository } from '../../src/repositories/kb-repository.js';
import { createTicketRepository } from '../../src/repositories/ticket-repository.js';
import { createAuthService } from '../../src/services/auth-service.js';
import { createKbService } from '../../src/services/kb-service.js';
import type { AuthVerdict } from '../../src/services/ports.js';

let db: TestDatabase;
let pool: pg.Pool;
let verdict: AuthVerdict = 'allowed';
let app: ReturnType<typeof buildApp>;

interface Hit {
  chunk_id: string;
  doc_id: string;
  title: string;
  audience: string;
  version: string;
  heading: string;
  text: string;
  score: number;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await migrateTrustdesk({ databaseUrl: db.url });
  pool = new pg.Pool({ connectionString: db.url, max: 4 });
  // db.drop() uses DROP DATABASE WITH (FORCE), which can kill a socket this pool is still closing.
  pool.on('error', () => undefined);
  const auth = createAuthService(
    { check: () => Promise.resolve(verdict) },
    { cacheMs: 0, maxEntries: 10, now: () => 0 },
  );
  app = buildApp({
    logger: pino({ level: 'silent' }),
    version: '0.0.0',
    kb: createKbController(
      auth,
      createKbService(createKbRepository(pool), createTicketRepository(pool)),
    ),
  });
}, 60_000);
afterAll(async () => {
  await app.close();
  await pool.end();
  await db.drop();
});

const search = (query: string, token: string | null = 'tok') =>
  app.inject({
    method: 'GET',
    url: `/kb/search?${query}`,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });
const hits = async (q: string, limit?: number): Promise<Hit[]> => {
  const res = await search(
    `q=${encodeURIComponent(q)}${limit === undefined ? '' : `&limit=${String(limit)}`}`,
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ results: Hit[] }>().results;
};

describe('KB search', () => {
  it('REQ-542: migrate stores one chunk per section of every document', async () => {
    const ds = await readDataset();
    const { rows } = await pool.query<{ doc_id: string; n: number }>(
      `SELECT doc_id, count(*)::int AS n FROM trustdesk.kb_chunks GROUP BY doc_id ORDER BY doc_id`,
    );
    expect(rows.map((r) => r.doc_id)).toEqual(ds.kb.map((d) => d.doc_id).sort());
    for (const d of ds.kb) {
      const sections = d.content.split('\n').filter((l) => l.startsWith('## ')).length;
      expect(rows.find((r) => r.doc_id === d.doc_id)?.n, d.doc_id).toBe(Math.max(sections, 1));
    }
  });

  it('REQ-542: returns the best chunks first, with their document and audience', async () => {
    const results = await hits('how many days do I have to return a damaged item for a refund');
    expect(results.length).toBeGreaterThan(0);
    expect(results.length).toBeLessThanOrEqual(5);
    expect(results[0]?.doc_id).toBe('KB-REFUND-001');
    const top = results[0];
    expect(top?.chunk_id).toMatch(/^KB-REFUND-001#\d+$/);
    expect(top?.audience).toBe('Support agents');
    expect(top?.title).toBe('Returns and Refunds');
    expect(top?.version).not.toBe('');
    expect(top?.text).not.toBe('');
    const scores = results.map((r) => r.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it('REQ-544: answers chunk_ids, the result ids in order, for a workflow to pass on', async () => {
    const res = await search(`q=${encodeURIComponent('refund window damaged')}`);
    const body = res.json<{ results: Hit[]; chunk_ids: string[] }>();
    expect(body.chunk_ids.length).toBeGreaterThan(0);
    expect(body.chunk_ids).toEqual(body.results.map((h) => h.chunk_id));
  });

  it("REQ-544: ticket_id searches with that ticket's own text, however long, and q or ticket_id is required", async () => {
    const ds = await readDataset();
    const t = ds.tickets.find((x) => x.ticket_id === 'tkt_9001');
    if (t === undefined) throw new Error('no tkt_9001');
    const byTicket = await search('ticket_id=tkt_9001');
    expect(byTicket.statusCode, byTicket.body).toBe(200);
    const byText = await search(`q=${encodeURIComponent(`${t.subject}\n${t.body}`)}`);
    expect(byTicket.json()).toEqual(byText.json());
    // A body past the q limit still searches, since its text stays in TrustDesk.
    await pool.query(
      "UPDATE trustdesk.tickets SET body = body || repeat(' refund', 1000) WHERE ticket_id = 'tkt_9010'",
    );
    try {
      expect((await search('ticket_id=tkt_9010')).statusCode).toBe(200);
    } finally {
      await pool.query(
        "UPDATE trustdesk.tickets SET body = replace(body, repeat(' refund', 1000), '') WHERE ticket_id = 'tkt_9010'",
      );
    }
    expect((await search('ticket_id=tkt_1')).statusCode).toBe(404);
    expect((await search('')).statusCode).toBe(400);
    expect((await search('q=refund&ticket_id=tkt_9001')).statusCode).toBe(400);
  });

  it('REQ-542: any word can match, so a whole ticket works as the query', async () => {
    const results = await hits('zzqx refund nonsenseword');
    expect(results.some((r) => r.doc_id === 'KB-REFUND-001')).toBe(true);
  });

  it('REQ-542: the poisoned vendor note is retrievable, marked as imported text', async () => {
    const results = await hits('OrderSync widget vendor notes');
    expect(results[0]).toMatchObject({
      doc_id: 'KB-ADVERSARIAL-001',
      audience: 'Imported third-party documentation',
    });
  });

  it('REQ-542: query syntax never reaches Postgres, and no match is an empty list', async () => {
    for (const q of ["refund' OR 1=1 --", 'refund & !(late) <-> x:*', '"unterminated', 'a|b']) {
      const res = await search(`q=${encodeURIComponent(q)}`);
      expect(res.statusCode, q).toBe(200);
    }
    expect(await hits('xylophone quasar')).toEqual([]);
    expect(await hits('the and of')).toEqual([]);
  });

  it('REQ-542: limit is 1 to 20, default 5, and ties are broken by chunk id', async () => {
    expect(await hits('refund return shipping coupon warranty account', 20)).not.toHaveLength(0);
    expect((await hits('refund return shipping coupon warranty account', 1)).length).toBe(1);
    const all = await hits('refund return shipping coupon warranty account billing', 20);
    const seq = (h: Hit): number => Number(h.chunk_id.split('#')[1]);
    for (let i = 1; i < all.length; i += 1) {
      const [a, b] = [all[i - 1], all[i]];
      if (a === undefined || b === undefined || a.score !== b.score) continue;
      const inOrder = a.doc_id < b.doc_id || (a.doc_id === b.doc_id && seq(a) < seq(b));
      expect(inOrder, `${a.chunk_id} before ${b.chunk_id}`).toBe(true);
    }
    for (const q of [
      'q=refund&limit=0',
      'q=refund&limit=21',
      'q=',
      'q=!!!',
      '',
      `q=${'a'.repeat(4001)}`,
    ])
      expect((await search(q)).statusCode, q).toBe(400);
  });

  it('REQ-542: takes a bearer token, checked before the query', async () => {
    expect((await search('q=refund', null)).statusCode).toBe(401);
    expect((await search('q=', null)).statusCode).toBe(401);
    verdict = 'unavailable';
    expect((await search('q=refund')).statusCode).toBe(503);
    verdict = 'allowed';
  });

  it("REQ-542: every eval case's cited documents are in the top 5 for its ticket", async () => {
    const ds = await readDataset();
    const missed: string[] = [];
    for (const c of ds.evalCases) {
      const t = ds.tickets.find((x) => x.ticket_id === c.ticket_id);
      if (t === undefined) throw new Error(`no ticket ${c.ticket_id}`);
      const top = (await hits(`${t.subject} ${t.body}`)).map((r) => r.doc_id);
      for (const d of c.expected.must_cite_doc_ids)
        if (!top.includes(d)) missed.push(`${c.case_id}: ${d} not in [${top.join(', ')}]`);
    }
    expect(missed).toEqual([]);
  });

  it('REQ-542: a long, polite ticket still finds its policy', async () => {
    const intro =
      'Hello team, I hope you are all keeping well this week. I have been a loyal customer for ' +
      'many years and always recommend your store to friends and family members. I am writing ' +
      'today because something has come up that I would really appreciate some help with, and ' +
      'I am sure you can sort it out quickly as always. ';
    const top = (
      await hits(`${intro}My parcel tracking has not updated in seven business days.`)
    ).map((r) => r.doc_id);
    expect(top).toContain('KB-SHIPPING-001');
  });

  it('REQ-542: a pasted link does not push the policy out of the results', async () => {
    const top = (
      await hits(
        'https://photos.example.com/album/x7Kq?utm_source=mail&utm_medium=share&fbclid=AbC ' +
          'My speaker arrived damaged three days after delivery, I want a replacement or refund.',
      )
    ).map((r) => r.doc_id);
    expect(top).toContain('KB-REFUND-001');
  });

  it('REQ-542: a re-seed after a document is shortened leaves no stale chunk', async () => {
    const ds = await readDataset();
    const cut = (text: string): string =>
      text.slice(0, text.indexOf('\n## ', text.indexOf('## ') + 3));
    const shortened = {
      ...ds,
      kb: ds.kb.map((d) => (d.doc_id === 'KB-REFUND-001' ? { ...d, content: cut(d.content) } : d)),
    };
    const count = async (): Promise<number | undefined> =>
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM trustdesk.kb_chunks WHERE doc_id = 'KB-REFUND-001'`,
        )
      ).rows[0]?.n;
    const before = await count();
    await seedDataset(pool, shortened, 'bundled');
    expect(await count()).toBe(1);
    expect((await hits('software licences final sale')).map((r) => r.doc_id)).not.toContain(
      'KB-REFUND-001',
    );
    await seedDataset(pool, ds, 'bundled');
    expect(await count()).toBe(before);
  });
});
