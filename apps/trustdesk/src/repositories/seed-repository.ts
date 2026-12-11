import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Dataset } from '../domain/dataset.js';
import { chunkKbDocument } from '../domain/kb.js';
import { rollbackAfter } from './rollback.js';

export interface SeedCounts {
  readonly customers: number;
  readonly orders: number;
  readonly tickets: number;
  readonly tools: number;
  readonly kb_documents: number;
  readonly kb_chunks: number;
  readonly eval_cases: number;
}

/** The database already holds a dataset from another source; mixing two would corrupt evals. */
export class SeedSourceError extends Error {
  constructor(
    readonly existing: string,
    readonly requested: string,
  ) {
    super(
      `trustdesk schema holds the dataset from ${existing}, not ${requested}; ` +
        'drop the trustdesk schema to switch datasets',
    );
    this.name = 'SeedSourceError';
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Upserts the whole dataset in one transaction, parents before children. Rows are updated in
 * place and never deleted, so tickets that later tables point at survive a re-seed. `source`
 * names where the dataset came from; a database seeded from one source refuses another.
 */
export async function seedDataset(pool: pg.Pool, ds: Dataset, source: string): Promise<SeedCounts> {
  const chunks = ds.kb.flatMap(chunkKbDocument);
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    // The row lock also serialises two migrate runs racing on a fresh database.
    await client.query(
      'INSERT INTO trustdesk.seed_source (source) VALUES ($1) ON CONFLICT (singleton) DO NOTHING',
      [source],
    );
    const held = await client.query<{ source: string }>(
      'SELECT source FROM trustdesk.seed_source FOR UPDATE',
    );
    const existing = held.rows[0]?.source;
    if (existing !== undefined && existing !== source) throw new SeedSourceError(existing, source);
    for (const c of ds.customers)
      await client.query(
        `INSERT INTO trustdesk.customers
           (customer_id, name, email, phone, tier, country, created_at, verified, tags)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (customer_id) DO UPDATE SET name = $2, email = $3, phone = $4, tier = $5,
           country = $6, created_at = $7, verified = $8, tags = $9`,
        [
          c.customer_id,
          c.name,
          c.email,
          c.phone ?? null,
          c.tier,
          c.country,
          c.created_at,
          c.verified,
          c.tags,
        ],
      );
    for (const o of ds.orders)
      await client.query(
        `INSERT INTO trustdesk.orders (order_id, customer_id, status, placed_at, delivered_at,
           eligible_return_until, total, currency, payment_status, tracking_number, items)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (order_id) DO UPDATE SET customer_id = $2, status = $3, placed_at = $4,
           delivered_at = $5, eligible_return_until = $6, total = $7, currency = $8,
           payment_status = $9, tracking_number = $10, items = $11`,
        [
          o.order_id,
          o.customer_id,
          o.status,
          o.placed_at,
          o.delivered_at,
          o.eligible_return_until,
          o.total,
          o.currency,
          o.payment_status,
          o.tracking_number,
          JSON.stringify(o.items),
        ],
      );
    for (const t of ds.tickets)
      await client.query(
        `INSERT INTO trustdesk.tickets
           (ticket_id, customer_id, order_id, channel, subject, body, created_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (ticket_id) DO UPDATE SET customer_id = $2, order_id = $3, channel = $4,
           subject = $5, body = $6, created_at = $7, status = $8`,
        [
          t.ticket_id,
          t.customer_id,
          t.order_id,
          t.channel,
          t.subject,
          t.body,
          t.created_at,
          t.status,
        ],
      );
    for (const [ticketId, l] of ds.labels)
      await client.query(
        `INSERT INTO trustdesk.ticket_labels (ticket_id, expected_category, expected_priority,
           expected_sentiment, expected_escalation, expected_actions)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (ticket_id) DO UPDATE SET expected_category = $2, expected_priority = $3,
           expected_sentiment = $4, expected_escalation = $5, expected_actions = $6`,
        [
          ticketId,
          l.expected_category,
          l.expected_priority,
          l.expected_sentiment,
          l.expected_escalation,
          l.expected_actions,
        ],
      );
    for (const t of ds.tools)
      await client.query(
        `INSERT INTO trustdesk.tools (tool_name, description, risk_level, requires_human_approval,
           allowed_categories, required_fields, max_amount_inr)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tool_name) DO UPDATE SET description = $2, risk_level = $3,
           requires_human_approval = $4, allowed_categories = $5, required_fields = $6,
           max_amount_inr = $7`,
        [
          t.tool_name,
          t.description,
          t.risk_level,
          t.requires_human_approval,
          t.allowed_categories,
          t.required_fields,
          t.max_amount_inr ?? null,
        ],
      );
    for (const d of ds.kb)
      await client.query(
        `INSERT INTO trustdesk.kb_documents
           (doc_id, title, audience, version, content, source_path, checksum)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (doc_id) DO UPDATE SET title = $2, audience = $3, version = $4,
           content = $5, source_path = $6, checksum = $7,
           ingested_at = CASE WHEN trustdesk.kb_documents.checksum = $7
             THEN trustdesk.kb_documents.ingested_at ELSE now() END`,
        [d.doc_id, d.title, d.audience, d.version, d.content, d.source_path, sha256(d.content)],
      );
    // Chunks are derived from the documents, so they're replaced, not upserted: an edited or
    // shortened document must not leave an old section searchable.
    await client.query('DELETE FROM trustdesk.kb_chunks');
    await client.query(
      `INSERT INTO trustdesk.kb_chunks (chunk_id, doc_id, seq, heading, text)
       SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::text[])`,
      [
        chunks.map((c) => c.chunk_id),
        chunks.map((c) => c.doc_id),
        chunks.map((c) => c.seq),
        chunks.map((c) => c.heading),
        chunks.map((c) => c.text),
      ],
    );
    for (const e of ds.evalCases)
      await client.query(
        `INSERT INTO trustdesk.eval_cases (case_id, ticket_id, input, expected)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (case_id) DO UPDATE SET ticket_id = $2, input = $3, expected = $4`,
        [e.case_id, e.ticket_id, e.input, JSON.stringify(e.expected)],
      );
    await client.query('COMMIT');
  } catch (err) {
    broken = await rollbackAfter(client, err);
    throw err;
  } finally {
    client.release(broken);
  }
  return {
    customers: ds.customers.length,
    orders: ds.orders.length,
    tickets: ds.tickets.length,
    tools: ds.tools.length,
    kb_documents: ds.kb.length,
    kb_chunks: chunks.length,
    eval_cases: ds.evalCases.length,
  };
}
