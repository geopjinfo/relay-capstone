import type { InputGuardPolicy, InputGuardVerdict } from './guard/input-guard.js';

export type ErrorClass = 'transient' | 'permanent';

/**
 * Codes a step or run can end with (SAD 13.1.8, run and step codes). `code_error`: a code step's
 * program threw, hit a sandbox limit or returned the wrong shape (REQ-497).
 */
export type StepErrorCode =
  | 'max_steps_exceeded'
  | 'max_reclaims_exceeded'
  | 'snapshot_mismatch'
  | 'template_unresolved'
  | 'approval_required'
  | 'ai_output_invalid'
  | 'ai_token_cap'
  | 'ai_budget_exceeded'
  | 'ai_model_not_allowed'
  | 'response_too_large'
  | 'upstream_timeout'
  | 'upstream_network'
  | 'upstream_http'
  | 'upstream_invalid_response'
  | 'invalid_comparison'
  | 'invalid_url'
  | 'invalid_request'
  | 'destination_blocked'
  | 'secret_unavailable'
  | 'secret_revoked'
  | 'code_error'
  | 'no_route_matched'
  | 'invalid_routing'
  | 'wait_timed_out'
  | 'child_run_failed'
  | 'child_run_refused'
  | 'child_run_timed_out'
  | 'connection_disabled'
  | 'connection_unusable'
  | 'connection_token_failed'
  | 'connection_consent_required'
  | 'ai_input_flagged'
  | 'ai_run_key_missing'
  | 'ai_key_required'
  | 'invalid_email'
  | 'recipient_not_allowed'
  | 'email_unavailable'
  | 'invalid_attachment'
  | 'operation_unavailable'
  | 'invalid_params'
  | 'output_mismatch'
  | 'knowledge_base_unavailable'
  | 'not_in_plan'
  | 'plan_limit_reached'
  | 'plan_limit_unreadable';

export interface StepError {
  readonly code: StepErrorCode;
  readonly message: string;
  /** The upstream's HTTP status, for upstream_http (SAD section 6). */
  readonly status?: number;
  /** The upstream's response body, as the client parsed it, for upstream_http. */
  readonly body?: unknown;
}

export interface TokenUsage {
  readonly prompt: number;
  readonly completion: number;
}

/** One model call inside an `ai` attempt: call 1 is the first, call 2 the repair (D-007, D-085). */
export interface AiCallRecord {
  readonly kind: 'ai_call';
  readonly call: 1 | 2;
  readonly promptVersion: string;
  readonly modelRequested: string;
  readonly modelReturned: string;
  /** Exactly what was sent, wrapper and resolved prompt included; personal data (SAD section 7). */
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly rawText: string;
  /** Empty when the reply parsed and matched output_schema. */
  readonly validationErrors: readonly string[];
  readonly tokens: TokenUsage;
  readonly finishReason: string;
  readonly meta?: Readonly<Record<string, string>>;
}

/** One send by a side-effect node, so the trace shows a receiver replay (REQ-051, D-087). */
export interface HttpCallRecord {
  readonly kind: 'http_call';
  /** The upstream's status, or null when no response came back (timeout, connection error). */
  readonly status: number | null;
  /** The receiver answered from its idempotency cache (x-mockworld-replayed: true). */
  readonly replayed: boolean;
  /** Set when this send ended the step failed. */
  readonly errorCode?: StepErrorCode;
}

/** The input guard's verdict on one attempt of an `ai` step (REQ-499, D-1195). */
export interface InputGuardRecord extends InputGuardVerdict {
  readonly kind: 'input_guard';
  readonly policy: InputGuardPolicy;
  /** `require_approval`: the approved approval at this step that let a flagged input through (REQ-499). */
  readonly approval_id?: string;
}

/** Per-attempt detail stored in steps.attempts; the worker appends them across retries. */
export type AttemptRecord = AiCallRecord | HttpCallRecord | InputGuardRecord;

export type StepResult =
  | {
      readonly kind: 'succeeded';
      readonly output: unknown;
      readonly next: string | null;
      readonly tokens?: TokenUsage;
      readonly attempts?: readonly AttemptRecord[];
    }
  // A duration, not a time: the checkpoint computes resume_at from the database clock (SAD 9f).
  | { readonly kind: 'wait_until'; readonly delayMs: number }
  | {
      readonly kind: 'wait_approval';
      readonly message: string;
      /** A guarded ai step parks with its verdict, so the trace shows why while it waits. */
      readonly attempts?: readonly AttemptRecord[];
    }
  // Parks until a matching event or the deadline; the checkpoint writes the waitpoint (REQ-284).
  | {
      readonly kind: 'wait_event';
      readonly event: string;
      readonly key: string;
      readonly timeoutMs: number;
      /** A call_workflow step: the run the api's router starts for this waitpoint (REQ-285). */
      readonly child?: { readonly workflowId: string; readonly input: object };
    }
  | {
      readonly kind: 'failed';
      readonly error: StepError;
      readonly class: ErrorClass;
      /** Tokens spent before the failure still count toward the run total (REQ-014). */
      readonly tokens?: TokenUsage;
      readonly attempts?: readonly AttemptRecord[];
      /** No connection was made, so nothing was sent: proof of no effect (REQ-585, D-1604). */
      readonly notSent?: true;
    };
