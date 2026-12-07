import { TrustdeskError } from '../domain/errors.js';
import {
  checkDraft,
  openedOn,
  returnWindow,
  type DraftIssue,
  type DraftToCheck,
  type ReturnWindow,
} from '../domain/policy.js';
import type { PolicyRepository, TicketRepository } from '../domain/ports.js';

export type WindowAnswer =
  | ReturnWindow
  | {
      readonly order_id: null;
      readonly opened_on: string;
      readonly eligible: false;
      readonly reason: 'no_order';
      readonly doc_id: string;
    };

export interface DraftVerdict {
  readonly pass: boolean;
  readonly issues: readonly DraftIssue[];
}

export interface PolicyService {
  window(ticketId: string): Promise<WindowAnswer & { readonly ticket_id: string }>;
  checkDraft(input: DraftToCheck): Promise<DraftVerdict>;
}

export function createPolicyService(
  tickets: TicketRepository,
  policy: PolicyRepository,
): PolicyService {
  return {
    async window(ticketId) {
      const ticket = await tickets.get(ticketId);
      if (ticket === null) throw new TrustdeskError('ticket_not_found', `no ticket ${ticketId}`);
      const rules = await policy.returnRules();
      const opened = openedOn(ticket.created_at);
      const order = ticket.order_id === null ? null : await policy.order(ticket.order_id);
      // The seed's foreign key guarantees the order; a missing row is a broken database.
      if (ticket.order_id !== null && order === null)
        throw new Error(`ticket ${ticketId} points at a missing order`);
      if (order === null)
        return {
          ticket_id: ticketId,
          order_id: null,
          opened_on: opened,
          eligible: false,
          reason: 'no_order',
          doc_id: rules[0]?.doc_id ?? 'KB-REFUND-001',
        };
      return { ticket_id: ticketId, ...returnWindow(order, opened, rules) };
    },

    async checkDraft(input) {
      const ids = [...new Set([...input.citations, ...input.retrieved])].filter((id) =>
        id.includes('#'),
      );
      const issues = checkDraft(input, await policy.chunkTexts(ids));
      return { pass: issues.length === 0, issues };
    },
  };
}
