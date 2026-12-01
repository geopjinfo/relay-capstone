import type { AuthService } from '../services/auth-service.js';
import type { KbService } from '../services/kb-service.js';
import type { KbHit } from '../services/ports.js';
import { answer, authorizer, type ErrorReply, type Reply } from './reply.js';

export interface KbController {
  authorize(authorization: string | undefined): Promise<ErrorReply | undefined>;
  search(
    by: { readonly q: string } | { readonly ticket_id: string },
    limit: number,
  ): Promise<Reply<{ readonly results: readonly KbHit[]; readonly chunk_ids: readonly string[] }>>;
}

export function createKbController(auth: AuthService, kb: KbService): KbController {
  return {
    authorize: authorizer(auth),
    search: (by, limit) =>
      answer(async () => {
        const results =
          'q' in by ? await kb.search(by.q, limit) : await kb.searchForTicket(by.ticket_id, limit);
        return { results, chunk_ids: results.map((h) => h.chunk_id) };
      }),
  };
}
