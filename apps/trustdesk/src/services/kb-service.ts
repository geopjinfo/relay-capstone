import { TrustdeskError } from '../domain/errors.js';
import { searchWords } from '../domain/kb.js';
import type { KbHit, KbRepository, TicketRepository } from '../domain/ports.js';

export interface KbService {
  search(query: string, limit: number): Promise<KbHit[]>;
  /** Searches with the ticket's own subject and body, so its text never has to fit in a URL. */
  searchForTicket(ticketId: string, limit: number): Promise<KbHit[]>;
}

export function createKbService(kb: KbRepository, tickets: TicketRepository): KbService {
  const search = async (query: string, limit: number): Promise<KbHit[]> => {
    if (!/[\p{L}\p{N}]/u.test(query))
      throw new TrustdeskError('invalid_request', 'the query has no letters or digits');
    // Only stop words is a real query that matches nothing, not a bad request.
    return kb.search(searchWords(query), limit);
  };
  return {
    search,
    async searchForTicket(ticketId, limit) {
      const ticket = await tickets.get(ticketId);
      if (ticket === null) throw new TrustdeskError('ticket_not_found', `no ticket ${ticketId}`);
      return search(`${ticket.subject}\n${ticket.body}`, limit);
    },
  };
}
