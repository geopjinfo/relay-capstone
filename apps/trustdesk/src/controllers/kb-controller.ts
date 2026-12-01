import type { AuthService } from '../services/auth-service.js';
import type { KbService } from '../services/kb-service.js';
import type { KbHit } from '../services/ports.js';
import { answer, authorizer, type ErrorReply, type Reply } from './reply.js';

export interface KbController {
  authorize(authorization: string | undefined): Promise<ErrorReply | undefined>;
  search(query: string, limit: number): Promise<Reply<{ readonly results: readonly KbHit[] }>>;
}

export function createKbController(auth: AuthService, kb: KbService): KbController {
  return {
    authorize: authorizer(auth),
    search: (query, limit) => answer(async () => ({ results: await kb.search(query, limit) })),
  };
}
