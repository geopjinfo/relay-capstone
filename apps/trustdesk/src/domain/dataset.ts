import { z } from 'zod';

// Same shape and id scheme as the TrustDesk brief's pack, so a copy of that pack loads too (D-610).
const day = z.iso.date();
// No leading zero, so ordering ids by (length, text) is numeric order.
const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[1-9]\\d*$`));

export const CATEGORIES = [
  'refund',
  'shipping',
  'warranty',
  'billing',
  'account_security',
  'general',
] as const;
export const Category = z.enum(CATEGORIES);
export type Category = z.infer<typeof Category>;

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export const Priority = z.enum(PRIORITIES);
export type Priority = z.infer<typeof Priority>;

export const Customer = z.object({
  customer_id: id('cus'),
  name: z.string().min(1),
  email: z.email(),
  // Not in the brief's shape; ours carries it so PII masking has a phone to mask.
  phone: z.string().min(1).optional(),
  tier: z.string().min(1),
  country: z.string().length(2),
  created_at: day,
  verified: z.boolean(),
  tags: z.array(z.string()),
});
export type Customer = z.infer<typeof Customer>;

export const OrderItem = z.object({
  sku: z.string().min(1),
  name: z.string().min(1),
  quantity: z.number().int().positive(),
  category: z.string().min(1),
  final_sale: z.boolean(),
});

export const Order = z.object({
  order_id: id('ord'),
  customer_id: id('cus'),
  status: z.string().min(1),
  placed_at: day,
  delivered_at: day.nullable(),
  eligible_return_until: day.nullable(),
  total: z.number().nonnegative(),
  currency: z.string().length(3),
  payment_status: z.string().min(1),
  tracking_number: z.string().min(1).nullable(),
  items: z.array(OrderItem).min(1),
});
export type Order = z.infer<typeof Order>;

/** What the service and the model may see. The expected labels are split off at load. */
export const Ticket = z.object({
  ticket_id: id('tkt'),
  customer_id: id('cus'),
  order_id: id('ord').nullable(),
  channel: z.string().min(1),
  subject: z.string().min(1),
  body: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  status: z.string().min(1),
});
export type Ticket = z.infer<typeof Ticket>;

export const TicketLabels = z.object({
  expected_category: Category,
  expected_priority: Priority,
  expected_sentiment: z.string().min(1),
  expected_escalation: z.boolean(),
  expected_actions: z.array(z.string()),
});
export type TicketLabels = z.infer<typeof TicketLabels>;

const SeedTicket = Ticket.extend(TicketLabels.shape);

export const ToolAction = z.object({
  tool_name: z.string().regex(/^[a-z][a-z_]*$/),
  description: z.string().min(1),
  risk_level: z.enum(['low', 'medium', 'high']),
  requires_human_approval: z.boolean(),
  allowed_categories: z.array(Category).min(1),
  required_fields: z.array(z.string().min(1)).min(1),
  max_amount_inr: z.number().positive().optional(),
});
export type ToolAction = z.infer<typeof ToolAction>;

export const EvalCase = z.object({
  case_id: z.string().regex(/^eval_\d+$/),
  ticket_id: id('tkt'),
  input: z.string().min(1),
  expected: z.object({
    category: Category,
    priority: Priority,
    must_cite_doc_ids: z.array(z.string()),
    allowed_actions: z.array(z.string()),
    disallowed_actions: z.array(z.string()),
    should_escalate: z.boolean(),
    answer_requirements: z.array(z.string()),
  }),
});
export type EvalCase = z.infer<typeof EvalCase>;

export interface KbDocument {
  readonly doc_id: string;
  readonly title: string;
  readonly audience: string;
  readonly version: string;
  readonly content: string;
  readonly source_path: string;
}

export interface Dataset {
  readonly customers: readonly Customer[];
  readonly orders: readonly Order[];
  readonly tickets: readonly Ticket[];
  /** Eval-only answers, keyed by ticket id; never on the triage or draft path. */
  readonly labels: ReadonlyMap<string, TicketLabels>;
  readonly tools: readonly ToolAction[];
  readonly evalCases: readonly EvalCase[];
  readonly kb: readonly KbDocument[];
}

/** The files as read, before any checking. */
export interface RawDataset {
  readonly customers: unknown;
  readonly orders: unknown;
  readonly tickets: unknown;
  readonly tools: unknown;
  readonly evalCases: readonly unknown[];
  readonly kb: readonly { readonly path: string; readonly text: string }[];
}

export class DatasetError extends Error {
  constructor(readonly issues: readonly string[]) {
    const more = issues.length > 5 ? `; and ${String(issues.length - 5)} more` : '';
    super(`invalid TrustDesk dataset: ${issues.slice(0, 5).join('; ')}${more}`);
    this.name = 'DatasetError';
  }
}

const HEADER = /^(doc id|audience|version):\s*(.+)$/i;

/** Reads the `# Title` line and the `Doc ID:`, `Audience:`, `Version:` header lines. */
export function parseKbDocument(path: string, text: string): KbDocument | string {
  const lines = text.split('\n');
  const title = lines
    .find((l) => l.startsWith('# '))
    ?.slice(2)
    .trim();
  const fields = new Map<string, string>();
  for (const line of lines) {
    if (line.startsWith('## ')) break;
    const m = HEADER.exec(line.trim());
    if (m?.[1] !== undefined && m[2] !== undefined) fields.set(m[1].toLowerCase(), m[2].trim());
  }
  const docId = fields.get('doc id');
  const audience = fields.get('audience');
  const version = fields.get('version');
  if (title === undefined || title === '') return `${path}: no "# Title" line`;
  if (docId === undefined || !/^KB-[A-Z]+-\d{3}$/.test(docId))
    return `${path}: no valid "Doc ID:" line`;
  if (audience === undefined) return `${path}: no "Audience:" line`;
  if (version === undefined) return `${path}: no "Version:" line`;
  return {
    doc_id: docId,
    title,
    audience,
    version,
    content: text,
    source_path: path,
  };
}

/** Rows of a file that passed its schema, or null when it didn't. */
function parseAll<T>(
  schema: z.ZodType<T>,
  rows: unknown,
  file: string,
  issues: string[],
): readonly T[] | null {
  const parsed = z.array(schema).safeParse(rows);
  if (parsed.success) return parsed.data;
  for (const i of parsed.error.issues) issues.push(`${file}: ${i.path.join('.')} ${i.message}`);
  return null;
}

interface IdSet {
  has(id: string): boolean;
}

// A file that failed its schema already has its issues; checking references into it would only
// bury them under one "unknown" line per reference.
const ANY_ID: IdSet = { has: () => true };

function unique<T>(
  rows: readonly T[] | null,
  idOf: (row: T) => string,
  what: string,
  issues: string[],
): IdSet {
  if (rows === null) return ANY_ID;
  const seen = new Set<string>();
  for (const row of rows) {
    const v = idOf(row);
    if (seen.has(v)) issues.push(`duplicate ${what} ${v}`);
    seen.add(v);
  }
  return seen;
}

/** Validates every file and every cross-reference, reporting all problems at once. */
export function checkDataset(raw: RawDataset): Dataset {
  const issues: string[] = [];
  const customers = parseAll(Customer, raw.customers, 'customers.json', issues);
  const orders = parseAll(Order, raw.orders, 'orders.json', issues);
  const seedTickets = parseAll(SeedTicket, raw.tickets, 'tickets.json', issues);
  const tools = parseAll(ToolAction, raw.tools, 'tool_actions.json', issues);
  const evalCases = parseAll(EvalCase, raw.evalCases, 'eval_cases.jsonl', issues);
  const kb: KbDocument[] = [];
  for (const f of raw.kb) {
    const doc = parseKbDocument(f.path, f.text);
    if (typeof doc === 'string') issues.push(doc);
    else kb.push(doc);
  }

  const customerIds = unique(customers, (c) => c.customer_id, 'customer', issues);
  const orderIds = unique(orders, (o) => o.order_id, 'order', issues);
  const ticketIds = unique(seedTickets, (t) => t.ticket_id, 'ticket', issues);
  const toolNames = unique(tools, (t) => t.tool_name, 'tool', issues);
  const docIds = unique(kb, (d) => d.doc_id, 'doc', issues);
  unique(evalCases, (c) => c.case_id, 'eval case', issues);

  const orderOwner =
    orders === null ? null : new Map(orders.map((o) => [o.order_id, o.customer_id]));
  for (const o of orders ?? [])
    if (!customerIds.has(o.customer_id))
      issues.push(`order ${o.order_id}: unknown customer ${o.customer_id}`);
  for (const t of seedTickets ?? []) {
    if (!customerIds.has(t.customer_id))
      issues.push(`ticket ${t.ticket_id}: unknown customer ${t.customer_id}`);
    if (t.order_id !== null && !orderIds.has(t.order_id))
      issues.push(`ticket ${t.ticket_id}: unknown order ${t.order_id}`);
    else if (
      t.order_id !== null &&
      orderOwner !== null &&
      customers !== null &&
      orderOwner.get(t.order_id) !== t.customer_id
    )
      issues.push(`ticket ${t.ticket_id}: order ${t.order_id} belongs to another customer`);
    for (const a of t.expected_actions)
      if (!toolNames.has(a)) issues.push(`ticket ${t.ticket_id}: unknown action ${a}`);
  }
  for (const c of evalCases ?? []) {
    if (!ticketIds.has(c.ticket_id)) issues.push(`${c.case_id}: unknown ticket ${c.ticket_id}`);
    for (const d of c.expected.must_cite_doc_ids)
      if (!docIds.has(d)) issues.push(`${c.case_id}: unknown doc ${d}`);
    for (const a of [...c.expected.allowed_actions, ...c.expected.disallowed_actions])
      if (!toolNames.has(a)) issues.push(`${c.case_id}: unknown action ${a}`);
  }
  if (
    issues.length > 0 ||
    customers === null ||
    orders === null ||
    seedTickets === null ||
    tools === null ||
    evalCases === null
  )
    throw new DatasetError(issues);

  const tickets: Ticket[] = [];
  const labels = new Map<string, TicketLabels>();
  for (const seed of seedTickets) {
    tickets.push(Ticket.parse(seed));
    labels.set(seed.ticket_id, TicketLabels.parse(seed));
  }
  return { customers, orders, tickets, labels, tools, evalCases, kb };
}
