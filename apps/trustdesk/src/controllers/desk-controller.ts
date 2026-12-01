import type { Escalation, NewDraft, NewEscalation, ReplyDraft } from '../domain/desk.js';
import type { AuthService } from '../services/auth-service.js';
import type { DeskService } from '../services/desk-service.js';
import { answer, authorizer, type ErrorReply, type Reply } from './reply.js';

export interface DeskController {
  authorize(authorization: string | undefined): Promise<ErrorReply | undefined>;
  storeDraft(key: string, draft: NewDraft): Promise<Reply<ReplyDraft>>;
  sendDraft(draftId: string): Promise<Reply<ReplyDraft>>;
  escalate(key: string, escalation: NewEscalation): Promise<Reply<Escalation>>;
}

export function createDeskController(auth: AuthService, desk: DeskService): DeskController {
  return {
    authorize: authorizer(auth),
    storeDraft: (key, draft) => answer(() => desk.storeDraft(key, draft)),
    sendDraft: (draftId) => answer(() => desk.sendDraft(draftId)),
    escalate: (key, escalation) => answer(() => desk.escalate(key, escalation)),
  };
}
