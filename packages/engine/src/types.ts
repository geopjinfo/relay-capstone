export type ErrorClass = 'transient' | 'permanent';

/** Codes a step or run can end with (SAD 13.1.8, run and step codes). */
export type StepErrorCode =
  | 'max_steps_exceeded'
  | 'max_reclaims_exceeded'
  | 'snapshot_mismatch'
  | 'template_unresolved'
  | 'approval_required'
  | 'ai_output_invalid'
  | 'response_too_large'
  | 'upstream_timeout'
  | 'upstream_network'
  | 'upstream_http'
  | 'upstream_invalid_response'
  | 'invalid_comparison'
  | 'invalid_url';

export interface StepError {
  readonly code: StepErrorCode;
  readonly message: string;
  /** The upstream's HTTP status, for upstream_http (SAD section 6). */
  readonly status?: number;
  /** The upstream's response body, as the client parsed it, for upstream_http. */
  readonly body?: unknown;
}

export type StepResult =
  | { readonly kind: 'succeeded'; readonly output: unknown; readonly next: string | null }
  // A duration, not a time: the checkpoint computes resume_at from the database clock (SAD 9f).
  | { readonly kind: 'wait_until'; readonly delayMs: number }
  | { readonly kind: 'wait_approval'; readonly message: string }
  | { readonly kind: 'failed'; readonly error: StepError; readonly class: ErrorClass };
