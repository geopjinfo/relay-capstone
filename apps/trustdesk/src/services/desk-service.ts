import {
  sameDraft,
  sameEscalation,
  type Escalation,
  type NewDraft,
  type NewEscalation,
  type ReplyDraft,
} from '../domain/desk.js';
import { TrustdeskError } from '../domain/errors.js';
import type { DeskRepository } from '../domain/ports.js';

export interface DeskService {
  storeDraft(key: string, draft: NewDraft): Promise<ReplyDraft>;
  sendDraft(draftId: string): Promise<ReplyDraft>;
  escalate(key: string, escalation: NewEscalation): Promise<Escalation>;
}

const reused = (key: string): TrustdeskError =>
  new TrustdeskError(
    'idempotency_key_reused',
    `Idempotency-Key ${key} was already used for a different request`,
  );

/** What the triage workflow leaves on a ticket (REQ-544): drafts, sends and escalations. */
export function createDeskService(repo: DeskRepository): DeskService {
  const requireTicket = async (ticketId: string): Promise<void> => {
    if (!(await repo.ticketExists(ticketId)))
      throw new TrustdeskError('ticket_not_found', `no ticket ${ticketId}`);
  };
  return {
    async storeDraft(key, draft) {
      await requireTicket(draft.ticket_id);
      const r = await repo.storeDraft(key, draft);
      if (!r.created && !sameDraft(r.draft, draft)) throw reused(key);
      return r.draft;
    },

    async sendDraft(draftId) {
      const sent = await repo.sendDraft(draftId);
      if (sent === null) throw new TrustdeskError('draft_not_found', `no draft ${draftId}`);
      return sent;
    },

    async escalate(key, escalation) {
      await requireTicket(escalation.ticket_id);
      const r = await repo.escalate(key, escalation);
      if (!r.created && !sameEscalation(r.escalation, escalation)) throw reused(key);
      return r.escalation;
    },
  };
}
