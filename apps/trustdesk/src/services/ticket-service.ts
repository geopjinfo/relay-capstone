import type { Ticket } from '../domain/dataset.js';
import { TrustdeskError } from '../domain/errors.js';
import { maskContext } from '../domain/pii.js';
import type { TicketContext, TicketPage, TicketRepository } from '../domain/ports.js';

/** Other orders and tickets of the customer returned with a context. */
export const RELATED_LIMIT = 5;

export interface TicketService {
  list(query: {
    readonly status?: string;
    readonly after?: string;
    readonly limit: number;
  }): Promise<TicketPage>;
  get(ticketId: string): Promise<Ticket>;
  context(ticketId: string): Promise<TicketContext>;
}

const notFound = (id: string) => new TrustdeskError('ticket_not_found', `no ticket ${id}`);

export function createTicketService(tickets: TicketRepository): TicketService {
  return {
    list: (query) => tickets.list(query),
    async get(ticketId) {
      const t = await tickets.get(ticketId);
      if (t === null) throw notFound(ticketId);
      return t;
    },
    async context(ticketId) {
      const c = await tickets.context(ticketId, RELATED_LIMIT);
      if (c === null) throw notFound(ticketId);
      // The context feeds the model and the desk page, so it never carries raw PII (REQ-547).
      return maskContext(c);
    },
  };
}
