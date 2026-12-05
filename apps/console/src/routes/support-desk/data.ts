// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- Zod Mini is safe under the console CSP.
import * as z from '@relay/contract/browser-zod';
import type { Run } from '@relay/contract';
import { queryOptions, type MutationKey, type QueryClient } from '@tanstack/react-query';

export const PREFIX = '/showcases/support-data';
export const WORKFLOW = 'wf_trustdesk_triage';

const TicketId = z.string().check(z.regex(/^tkt_[1-9]\d*$/));
const TicketRow = z.object({ ticket_id: TicketId, status: z.string() });
export const TicketList = z.object({
  tickets: z.array(TicketRow),
  next_after: z.nullable(TicketId),
});

const Order = z.object({ order_id: z.string(), status: z.string() });
export const Context = z.object({
  ticket: z.extend(TicketRow, { subject: z.string(), body: z.string() }),
  customer: z.object({ name: z.string(), email: z.string(), phone: z.optional(z.string()) }),
  order: z.nullable(Order),
  recent_orders: z.array(Order),
  history: z.array(z.extend(TicketRow, { subject: z.string() })),
});

export const Eval = z.object({ report: z.nullable(z.record(z.string(), z.unknown())) });

const Draft = z.object({ reply: z.string(), citations: z.array(z.string()) });
const Check = z.object({
  body: z.object({
    pass: z.boolean(),
    issues: z.array(z.object({ code: z.string(), detail: z.string() })),
  }),
});
const Escalation = z.object({ body: z.object({ reason: z.string() }) });

const REPLY_GATES = new Set(['approve_reply', 'approve_review']);

export function resultOf(run: Run) {
  const output = (node: string) => run.steps.findLast((step) => step.node_id === node)?.output;
  const draft = Draft.safeParse(output('draft')).data;
  const check = Check.safeParse(output('check')).data?.body;
  const escalation = run.steps.find((step) => step.node_id.startsWith('escalate_'));
  // An eligible refund parks on approve_review (reply plus refund review, REQ-545), others on approve_reply.
  const gate = run.steps.findLast((step) => REPLY_GATES.has(step.node_id));
  return {
    draft: check?.issues.some((issue) => issue.code === 'pii_leak') === false ? draft : undefined,
    check,
    escalation: Escalation.safeParse(escalation?.output).data?.body.reason,
    approvalId: gate?.approval_id,
    refundReview: gate?.node_id === 'approve_review',
  };
}

/** Each ticket's trigger key, and its run once one started. */
export type Triages = ReadonlyMap<string, { idempotencyKey: string; runId?: string }>;
const NONE: Triages = new Map();
// In the query client so it outlives the page and goes when the credential does (D-1242).
export const triages = queryOptions({
  queryKey: ['support-desk', 'triages'],
  queryFn: ({ client, queryKey }): Triages => client.getQueryData<Triages>(queryKey) ?? NONE,
  initialData: NONE,
  staleTime: Infinity,
  gcTime: Infinity,
});

/**
 * Call at the start of a mutationFn: the result says whether that mutation is still in the
 * cache. A credential end clears it, and its late answer must not land in the next session.
 */
export function stillCurrent(queryClient: QueryClient, mutationKey: MutationKey): () => boolean {
  const cache = queryClient.getMutationCache();
  const mine = cache.find({ mutationKey, exact: true, status: 'pending' });
  return () => mine !== undefined && cache.getAll().includes(mine);
}
