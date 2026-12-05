/** TrustDesk's one tool, from the brief's catalog (REQ-545, D-AO3). */
export const REFUND_REVIEW_TOOL = 'start_refund_review';

export interface RefundReview {
  readonly status: 'review_opened';
  readonly reference_id: string;
  readonly order_id: string;
  readonly amount: number;
  readonly currency: string;
}

/** A review this call opened, or (`replayed`) the one an earlier call with its key opened. */
export interface ToolOutcome {
  readonly review: RefundReview;
  readonly replayed: boolean;
}
