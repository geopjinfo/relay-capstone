import type { Ticket } from '../domain/dataset.js';
import { TrustdeskError, type TrustdeskErrorStatus } from '../domain/errors.js';
import type { AuthService } from '../services/auth-service.js';
import type { TicketContext, TicketPage } from '../services/ports.js';
import type { TicketService } from '../services/ticket-service.js';

export interface ErrorBody {
  readonly error: { readonly code: string; readonly message: string };
}

export interface ErrorReply {
  readonly status: TrustdeskErrorStatus;
  readonly body: ErrorBody;
}

export type Reply<T> = { readonly status: 200; readonly body: T } | ErrorReply;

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

const refusal = (err: unknown): ErrorReply => {
  if (!(err instanceof TrustdeskError)) throw err;
  return { status: err.status, body: { error: { code: err.code, message: err.message } } };
};

async function answer<T>(run: () => Promise<T>): Promise<Reply<T>> {
  try {
    return { status: 200, body: await run() };
  } catch (err) {
    return refusal(err);
  }
}

export function createTicketController(
  auth: AuthService,
  tickets: TicketService,
): TicketController {
  return {
    async authorize(authorization) {
      try {
        await auth.require(authorization);
        return undefined;
      } catch (err) {
        return refusal(err);
      }
    },
    list: (query) => answer(() => tickets.list(query)),
    get: (ticketId) => answer(() => tickets.get(ticketId)),
    context: (ticketId) => answer(() => tickets.context(ticketId)),
  };
}
