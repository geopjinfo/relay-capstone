import { TrustdeskError } from '../domain/errors.js';
import type { AuthService } from '../services/auth-service.js';
import type { Ticket } from '../domain/dataset.js';
import type { TicketContext, TicketPage } from '../services/ports.js';
import type { TicketService } from '../services/ticket-service.js';

export interface ErrorBody {
  readonly error: { readonly code: string; readonly message: string };
}

export type Reply<T> =
  | { readonly status: 200; readonly body: T }
  | { readonly status: number; readonly body: ErrorBody };

export interface TicketController {
  list(
    authorization: string | undefined,
    query: { readonly status?: string; readonly after?: string; readonly limit: number },
  ): Promise<Reply<TicketPage>>;
  get(authorization: string | undefined, ticketId: string): Promise<Reply<Ticket>>;
  context(authorization: string | undefined, ticketId: string): Promise<Reply<TicketContext>>;
}

async function answer<T>(run: () => Promise<T>): Promise<Reply<T>> {
  try {
    return { status: 200, body: await run() };
  } catch (err) {
    if (!(err instanceof TrustdeskError)) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}

export function createTicketController(
  auth: AuthService,
  tickets: TicketService,
): TicketController {
  return {
    list: (authorization, query) =>
      answer(async () => {
        await auth.require(authorization);
        return tickets.list(query);
      }),
    get: (authorization, ticketId) =>
      answer(async () => {
        await auth.require(authorization);
        return tickets.get(ticketId);
      }),
    context: (authorization, ticketId) =>
      answer(async () => {
        await auth.require(authorization);
        return tickets.context(ticketId);
      }),
  };
}
