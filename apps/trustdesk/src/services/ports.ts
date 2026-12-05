import type { Customer, Order, Ticket } from '../domain/dataset.js';
import type { Escalation, NewDraft, NewEscalation, ReplyDraft } from '../domain/desk.js';
import type { ReturnRule } from '../domain/policy.js';
import type { RefundReview } from '../domain/tool.js';

export type AuthVerdict = 'allowed' | 'denied' | 'unavailable';

/** Relay's own judgement of a bearer token. */
export interface RelayAuth {
  check(token: string): Promise<AuthVerdict>;
}

export interface TicketSummary {
  readonly ticket_id: string;
  readonly customer_id: string;
  readonly order_id: string | null;
  readonly channel: string;
  readonly subject: string;
  readonly created_at: string;
  readonly status: string;
}

export interface TicketPage {
  readonly tickets: readonly TicketSummary[];
  /** Pass as `after` for the next page; null on the last one. */
  readonly next_after: string | null;
}

export interface TicketContext {
  readonly ticket: Ticket;
  readonly customer: Customer;
  readonly order: Order | null;
  /** The customer's other orders, newest first. */
  readonly recent_orders: readonly Order[];
  /** The customer's other tickets, newest first. */
  readonly history: readonly TicketSummary[];
}

export interface TicketRepository {
  list(query: {
    readonly status?: string;
    readonly after?: string;
    readonly limit: number;
  }): Promise<TicketPage>;
  get(ticketId: string): Promise<Ticket | null>;
  context(ticketId: string, related: number): Promise<TicketContext | null>;
}

export interface KbHit {
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly title: string;
  readonly audience: string;
  readonly version: string;
  readonly heading: string;
  readonly text: string;
  readonly score: number;
}

export interface KbRepository {
  /** Chunks matching any of the words, best first; empty words find nothing. */
  search(words: readonly string[], limit: number): Promise<KbHit[]>;
  /** The chunks with these ids that exist, in the order given. */
  chunks(ids: readonly string[]): Promise<KbPassage[]>;
}

export type KbPassage = Omit<KbHit, 'score'>;

export interface PolicyRepository {
  returnRules(): Promise<ReturnRule[]>;
  order(orderId: string): Promise<Order | null>;
  /** The text of each of these chunk ids that exists. */
  chunkTexts(ids: readonly string[]): Promise<Map<string, string>>;
}

export interface DeskRepository {
  ticketExists(ticketId: string): Promise<boolean>;
  /** Writes once per key; a later call with the key gets the first call's row. */
  storeDraft(
    key: string,
    draft: NewDraft,
  ): Promise<{ readonly created: boolean; readonly draft: ReplyDraft }>;
  /** Marks a pending draft sent; a sent one comes back unchanged, an unknown one as null. */
  sendDraft(draftId: string): Promise<ReplyDraft | null>;
  escalate(
    key: string,
    escalation: NewEscalation,
  ): Promise<{ readonly created: boolean; readonly escalation: Escalation }>;
}

export interface ToolRepository {
  /** Opens a review for the order's total; null when the order is unknown or a conflict wrote nothing. */
  openRefundReview(key: string, orderId: string): Promise<RefundReview | null>;
  findByKey(key: string): Promise<RefundReview | null>;
  findOpenByOrder(orderId: string): Promise<RefundReview | null>;
  orderExists(orderId: string): Promise<boolean>;
}
