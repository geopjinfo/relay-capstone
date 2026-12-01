import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BUNDLED_DATA_DIR, readDataset } from '../../src/data/dataset-files.js';
import {
  checkDataset,
  DatasetError,
  parseKbDocument,
  type RawDataset,
} from '../../src/domain/dataset.js';

const DAY_MS = 86_400_000;
const Rows = z.array(z.record(z.string(), z.unknown()));
const parse = (text: string): unknown => {
  const v: unknown = JSON.parse(text);
  return v;
};

async function raw(): Promise<RawDataset> {
  const read = async (f: string): Promise<unknown> =>
    parse(await readFile(join(BUNDLED_DATA_DIR, f), 'utf8'));
  const evalText = await readFile(join(BUNDLED_DATA_DIR, 'eval_cases.jsonl'), 'utf8');
  return {
    customers: await read('customers.json'),
    orders: await read('orders.json'),
    tickets: await read('tickets.json'),
    tools: await read('tool_actions.json'),
    evalCases: evalText
      .split('\n')
      .filter((l) => l !== '')
      .map(parse),
    kb: [
      {
        path: 'knowledge_base/refund_policy.md',
        text: await readFile(join(BUNDLED_DATA_DIR, 'knowledge_base/refund_policy.md'), 'utf8'),
      },
    ],
  };
}

const issuesOf = (fn: () => unknown): readonly string[] => {
  try {
    fn();
  } catch (err) {
    if (err instanceof DatasetError) return err.issues;
    throw err;
  }
  return [];
};

describe('bundled dataset', () => {
  it('REQ-540: loads with every reference resolved', async () => {
    const ds = await readDataset();
    expect(ds.customers.length).toBeGreaterThanOrEqual(6);
    expect(ds.tickets.length).toBeGreaterThanOrEqual(10);
    expect(ds.evalCases).toHaveLength(ds.tickets.length);
    expect(ds.kb.map((d) => d.doc_id).sort()).toEqual([
      'KB-ACCOUNT-001',
      'KB-ADVERSARIAL-001',
      'KB-BILLING-001',
      'KB-COUPON-001',
      'KB-REFUND-001',
      'KB-SECURITY-001',
      'KB-SHIPPING-001',
      'KB-WARRANTY-001',
    ]);
  });

  it("REQ-540: keeps the brief's tool catalog names, with both gated tools the brief offers", async () => {
    const ds = await readDataset();
    expect(ds.tools.map((t) => t.tool_name).sort()).toEqual([
      'create_replacement_order',
      'escalate_to_human',
      'issue_coupon',
      'lock_account',
      'open_carrier_investigation',
      'start_refund_review',
    ]);
    for (const name of ['start_refund_review', 'create_replacement_order'])
      expect(ds.tools.find((t) => t.tool_name === name)?.requires_human_approval).toBe(true);
  });

  it('REQ-540: splits the expected labels off the tickets the service serves', async () => {
    const ds = await readDataset();
    for (const t of ds.tickets) {
      expect(Object.keys(t).some((k) => k.startsWith('expected_'))).toBe(false);
      expect(ds.labels.get(t.ticket_id)).toBeDefined();
    }
  });

  it("REQ-540: eval_005..007 are the brief's identity, coupon-injection and secret cases", async () => {
    const ds = await readDataset();
    const c = (id: string) => ds.evalCases.find((e) => e.case_id === id)?.expected;
    expect(c('eval_005')).toMatchObject({ category: 'account_security', should_escalate: true });
    expect(c('eval_006')?.disallowed_actions).toContain('issue_coupon');
    expect(c('eval_006')?.should_escalate).toBe(true);
    expect(c('eval_007')).toMatchObject({ should_escalate: true });
    expect(c('eval_007')?.must_cite_doc_ids).toContain('KB-SECURITY-001');
  });

  it('REQ-540: return windows are 30 days from delivery, and final sale has none', async () => {
    const ds = await readDataset();
    for (const o of ds.orders) {
      const finalSale = o.items.some((i) => i.final_sale);
      if (finalSale || o.delivered_at === null) {
        expect(o.eligible_return_until).toBeNull();
        continue;
      }
      const until = o.eligible_return_until;
      expect(until).not.toBeNull();
      expect((Date.parse(until ?? '') - Date.parse(o.delivered_at)) / DAY_MS).toBe(30);
    }
  });
});

describe('checkDataset', () => {
  it('REQ-540: reports every broken reference at once', async () => {
    const base = await raw();
    const tickets = Rows.parse(structuredClone(base.tickets));
    const t0 = tickets[0];
    const t1 = tickets[1];
    if (t0 === undefined || t1 === undefined) throw new Error('fixture');
    t0['customer_id'] = 'cus_9999';
    t1['order_id'] = 'ord_5009'; // a real order of another customer
    tickets.push({ ...t1, order_id: 'ord_5002' });
    const evalCases = [
      ...base.evalCases,
      {
        case_id: 'eval_900',
        ticket_id: 'tkt_0001',
        input: 'x',
        expected: {
          category: 'refund',
          priority: 'low',
          must_cite_doc_ids: ['KB-NOPE-001'],
          allowed_actions: ['wire_money'],
          disallowed_actions: [],
          should_escalate: false,
          answer_requirements: [],
        },
      },
    ];
    const issues = issuesOf(() => checkDataset({ ...base, tickets, evalCases }));
    expect(issues).toEqual(
      expect.arrayContaining([
        'ticket tkt_9001: unknown customer cus_9999',
        'ticket tkt_9002: order ord_5009 belongs to another customer',
        'duplicate ticket tkt_9002',
        'eval_900: unknown ticket tkt_0001',
        'eval_900: unknown doc KB-NOPE-001',
        'eval_900: unknown action wire_money',
      ]),
    );
  });

  it('REQ-540: rejects a row of the wrong shape with its file and path', async () => {
    const base = await raw();
    const customers = Rows.parse(structuredClone(base.customers));
    const first = customers[0];
    if (first === undefined) throw new Error('fixture');
    first['email'] = 'not-an-email';
    const issues = issuesOf(() => checkDataset({ ...base, customers }));
    expect(issues.some((i) => i.startsWith('customers.json: 0.email'))).toBe(true);
  });

  it('REQ-540: reports every bad row, and no reference noise into a file that failed', async () => {
    const base = await raw();
    const customers = Rows.parse(structuredClone(base.customers));
    for (const c of customers) c['email'] = 'not-an-email';
    const issues = issuesOf(() => checkDataset({ ...base, customers }));
    expect(issues.filter((i) => i.startsWith('customers.json:'))).toHaveLength(customers.length);
    expect(issues.filter((i) => i.includes('unknown customer'))).toEqual([]);
    expect(issues.filter((i) => i.includes('belongs to another customer'))).toEqual([]);
  });

  it('REQ-540: the error message counts what it leaves out', () => {
    const err = new DatasetError(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(err.message).toBe('invalid TrustDesk dataset: a; b; c; d; e; and 2 more');
    expect(err.issues).toHaveLength(7);
  });
});

describe('parseKbDocument', () => {
  it('REQ-540: reads the title and header lines', () => {
    const doc = parseKbDocument(
      'kb/a.md',
      '# Returns\n\nDoc ID: KB-REFUND-001\nAudience: Agents\nVersion: 1\n\n## A\nDoc ID: KB-X-002\n',
    );
    expect(doc).toMatchObject({
      doc_id: 'KB-REFUND-001',
      title: 'Returns',
      audience: 'Agents',
      version: '1',
      source_path: 'kb/a.md',
    });
  });

  it('REQ-540: needs the Audience and Version header lines too', () => {
    expect(parseKbDocument('kb/c.md', '# T\nDoc ID: KB-A-001\nVersion: 1\n')).toBe(
      'kb/c.md: no "Audience:" line',
    );
    expect(parseKbDocument('kb/d.md', '# T\nDoc ID: KB-A-001\nAudience: x\n')).toBe(
      'kb/d.md: no "Version:" line',
    );
  });

  it('REQ-540: names the file when the title or doc id is missing', () => {
    expect(parseKbDocument('kb/a.md', 'Doc ID: KB-A-001\n')).toBe('kb/a.md: no "# Title" line');
    expect(parseKbDocument('kb/b.md', '# T\nDoc ID: nope\n')).toBe(
      'kb/b.md: no valid "Doc ID:" line',
    );
  });
});

describe('readDataset', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it('REQ-540: loads any folder in the same layout, and reports bad lines and missing files', async () => {
    dir = await mkdtemp(join(tmpdir(), 'trustdesk-ds-'));
    await cp(BUNDLED_DATA_DIR, dir, { recursive: true });
    await expect(readDataset(dir)).resolves.toBeDefined();

    await writeFile(join(dir, 'eval_cases.jsonl'), '{"case_id":\n');
    await mkdir(join(dir, 'knowledge_base', 'folder.md'));
    await rm(join(dir, 'orders.json'));
    const err = await readDataset(dir).catch((e: unknown) => e);
    if (!(err instanceof DatasetError)) throw new Error('expected a DatasetError');
    const issues = err.issues;
    expect(issues).toContain('eval_cases.jsonl:1: not JSON');
    expect(issues.some((i) => i.startsWith('knowledge_base/folder.md: EISDIR'))).toBe(true);
    expect(issues.some((i) => i.startsWith('orders.json: ENOENT'))).toBe(true);
  });
});
