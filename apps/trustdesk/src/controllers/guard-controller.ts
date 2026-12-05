import type { AuthService } from '../services/auth-service.js';
import type { GuardInput, GuardService, GuardVerdict } from '../services/guard-service.js';
import { answer, authorizer, type ErrorReply, type Reply } from './reply.js';

export interface GuardController {
  authorize(authorization: string | undefined): Promise<ErrorReply | undefined>;
  check(input: GuardInput): Promise<Reply<GuardVerdict>>;
}

export function createGuardController(auth: AuthService, guard: GuardService): GuardController {
  return {
    authorize: authorizer(auth),
    check: (input) => answer(() => guard.check(input)),
  };
}
