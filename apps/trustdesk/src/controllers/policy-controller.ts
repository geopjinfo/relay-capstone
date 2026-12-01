import type { DraftToCheck } from '../domain/policy.js';
import type { AuthService } from '../services/auth-service.js';
import type { DraftVerdict, PolicyService, WindowAnswer } from '../services/policy-service.js';
import { answer, authorizer, type ErrorReply, type Reply } from './reply.js';

export interface PolicyController {
  authorize(authorization: string | undefined): Promise<ErrorReply | undefined>;
  window(ticketId: string): Promise<Reply<WindowAnswer & { readonly ticket_id: string }>>;
  checkDraft(input: DraftToCheck): Promise<Reply<DraftVerdict>>;
}

export function createPolicyController(auth: AuthService, policy: PolicyService): PolicyController {
  return {
    authorize: authorizer(auth),
    window: (ticketId) => answer(() => policy.window(ticketId)),
    checkDraft: (input) => answer(() => policy.checkDraft(input)),
  };
}
