import type { Ticket } from '../domain/dataset.js';
import type { AuthService } from '../services/auth-service.js';
import type { TicketContext, TicketPage } from '../services/ports.js';
import type { TicketService } from '../services/ticket-service.js';
import { answer, authorizer, type ErrorReply, type Reply } from './reply.js';

export type { ErrorBody, ErrorReply, Reply } from './reply.js';

export interface TicketController {
  /** Undefined when the caller may go on; the refusal to send otherwise. */
  authorize(authorization: string | undefined): Promise<ErrorReply | undefined>;
  list(query: {
    readonly status?: string;
    readonly after?: string;
    readonly limit: number;
  }): Promise<Reply<TicketPage>>;
  get(ticketId: string): Promise<Reply<Ticket>>;
  context(ticketId: string): Promise<Reply<TicketContext>>;
}

export function createTicketController(
  auth: AuthService,
  tickets: TicketService,
): TicketController {
  return {
    authorize: authorizer(auth),
    list: (query) => answer(() => tickets.list(query)),
    get: (ticketId) => answer(() => tickets.get(ticketId)),
    context: (ticketId) => answer(() => tickets.context(ticketId)),
  };
}
