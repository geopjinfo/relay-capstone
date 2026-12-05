export type DraftStatus = 'pending' | 'sent';

export interface ReplyDraft {
  readonly draft_id: string;
  readonly ticket_id: string;
  readonly status: DraftStatus;
  readonly text: string;
  readonly citations: readonly string[];
  readonly created_at: string;
  readonly sent_at: string | null;
}

export const ESCALATION_REASONS = [
  'low_confidence',
  'model_escalated',
  'check_failed',
  'guard_flagged',
] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export interface Escalation {
  readonly escalation_id: string;
  readonly ticket_id: string;
  readonly reason: EscalationReason;
  readonly note: string | null;
  readonly created_at: string;
}

export interface NewDraft {
  readonly ticket_id: string;
  readonly text: string;
  readonly citations: readonly string[];
}

export interface NewEscalation {
  readonly ticket_id: string;
  readonly reason: EscalationReason;
  readonly note: string | null;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether a stored draft is what this request would have written. */
export const sameDraft = (stored: ReplyDraft, req: NewDraft): boolean =>
  stored.ticket_id === req.ticket_id &&
  stored.text === req.text &&
  sameList(stored.citations, req.citations);

export const sameEscalation = (stored: Escalation, req: NewEscalation): boolean =>
  stored.ticket_id === req.ticket_id && stored.reason === req.reason && stored.note === req.note;
