import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createEmailOutboxRepository,
  createPool,
  type EmailOutboxRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
const pools: pg.Pool[] = [];
const logins: string[] = [];
let api: EmailOutboxRepository;
let apiPool: pg.Pool;
let worker: EmailOutboxRepository;

async function poolAs(role: 'relay_api' | 'relay_worker'): Promise<pg.Pool> {
  const login = `${role}_login_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE ${role}`);
  logins.push(login);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  const pool = createPool(
    {
      connectionString: url.toString(),
      max: 4,
      applicationName: `${role}:test`,
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pools.push(pool);
  return pool;
}

async function queue(to = 'a@example.com'): Promise<string> {
  const id = `eml_${randomUUID()}`;
  await api.enqueue({
    id,
    template: 'verify_email',
    to,
    subject: 'Verify your email',
    text: 'Open https://relay.example/#/verify?token=secret-token',
    html: '<p>Open the link</p>',
  });
  return id;
}

const row = async (id: string) =>
  (
    await db.pool.query<{
      status: string;
      body_text: string | null;
      body_html: string | null;
      subject: string | null;
      attempts: number;
      lease_owner: string | null;
      last_error: string | null;
      provider_message_id: string | null;
    }>('SELECT * FROM email_outbox WHERE id = $1', [id])
  ).rows[0];

beforeAll(async () => {
  db = await createTestDatabase();
  // Each side through its own role, so the grants are part of what's tested.
  apiPool = await poolAs('relay_api');
  api = createEmailOutboxRepository(createDb(apiPool));
  worker = createEmailOutboxRepository(createDb(await poolAs('relay_worker')));
});
afterAll(async () => {
  for (const p of pools) await p.end();
  for (const l of logins) await db.pool.query(`DROP ROLE IF EXISTS ${l}`);
  await db.drop();
});

describe('email outbox', () => {
  it('REQ-728: a queued email is claimed once, sent, and keeps no body after', async () => {
    const id = await queue();
    const [first] = await worker.claim('w1', 10, 60);
    expect(first).toMatchObject({
      id,
      to: 'a@example.com',
      attempt: 1,
      html: '<p>Open the link</p>',
    });
    expect(await worker.claim('w2', 10, 60)).toEqual([]);
    expect(await worker.markSent(id, 'w1', 'msg_1')).toBe(true);
    expect(await row(id)).toMatchObject({
      status: 'sent',
      body_text: null,
      body_html: null,
      subject: null,
      provider_message_id: 'msg_1',
      lease_owner: null,
    });
    expect(await worker.claim('w1', 10, 60)).toEqual([]);
  });

  it('REQ-728: two workers draining at once never take the same email', async () => {
    const ids = await Promise.all(Array.from({ length: 12 }, () => queue()));
    const [a, b] = await Promise.all([worker.claim('wa', 20, 60), worker.claim('wb', 20, 60)]);
    const taken = [...a, ...b].map((e) => e.id).filter((id) => ids.includes(id));
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken.length).toBe(12);
    for (const e of a) await worker.markSent(e.id, 'wa', 'm');
    for (const e of b) await worker.markSent(e.id, 'wb', 'm');
  });

  it('REQ-728: a lapsed lease makes the email due again, and the old holder is fenced out', async () => {
    const id = await queue();
    await worker.claim('w_dead', 10, 60);
    await db.pool.query(
      `UPDATE email_outbox SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    const again = await worker.claim('w_new', 10, 60);
    expect(again.map((e) => [e.id, e.attempt])).toEqual([[id, 2]]);
    expect(await worker.markSent(id, 'w_dead', 'late')).toBe(false);
    expect(await worker.markSent(id, 'w_new', 'msg_2')).toBe(true);
  });

  it('REQ-728: a retry keeps the body and waits; a failure clears it', async () => {
    const id = await queue();
    await worker.claim('w1', 10, 60);
    expect(await worker.retryLater(id, 'w1', 300, 'upstream_timeout (transient)')).toBe(true);
    expect(await row(id)).toMatchObject({ status: 'pending', lease_owner: null, attempts: 1 });
    expect((await row(id))?.body_text).not.toBeNull();
    expect(await worker.claim('w1', 10, 60)).toEqual([]);
    await db.pool.query(`UPDATE email_outbox SET next_attempt_at = now() WHERE id = $1`, [id]);
    await worker.claim('w1', 10, 60);
    expect(await worker.markFailed(id, 'w1', 'x'.repeat(900))).toBe(true);
    const failed = await row(id);
    expect(failed).toMatchObject({ status: 'failed', body_text: null, body_html: null });
    expect(failed?.last_error).toHaveLength(500);
  });

  it('REQ-728: a release hands the email back without counting the attempt', async () => {
    const id = await queue();
    await worker.claim('w1', 10, 60);
    expect(await worker.release(id, 'w1')).toBe(true);
    const [back] = await worker.claim('w2', 10, 60);
    expect(back).toMatchObject({ id, attempt: 1 });
    await worker.markSent(id, 'w2', 'm');
  });

  it('REQ-728: retention deletes only settled rows past the window', async () => {
    const pending = await queue();
    const old = await queue();
    await worker.claim('w1', 10, 60);
    await worker.markSent(old, 'w1', 'm');
    await worker.release(pending, 'w1');
    await db.pool.query(
      `UPDATE email_outbox SET settled_at = now() - interval '8 days' WHERE id = $1`,
      [old],
    );
    expect(await worker.purgeSettled(7 * 86_400, 100)).toBe(1);
    expect(await row(old)).toBeUndefined();
    expect(await row(pending)).toBeDefined();
  });

  it('REQ-728: the database refuses a pending row with no body or a settled row that keeps one', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO email_outbox (id, template, to_address) VALUES ($1, 'invite', 'a@b.io')`,
        [`eml_${randomUUID()}`],
      ),
    ).rejects.toThrow(/check constraint/);
    const id = await queue();
    await expect(
      db.pool.query(`UPDATE email_outbox SET status = 'sent', settled_at = now() WHERE id = $1`, [
        id,
      ]),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.pool.query(
        `UPDATE email_outbox SET status = 'sent', settled_at = now(), body_text = NULL,
                body_html = NULL WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
