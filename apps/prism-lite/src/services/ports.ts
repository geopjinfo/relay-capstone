import type { Target } from '../domain/aliases.js';
import type { VirtualKey } from '../domain/keys.js';

/** The request body as validated, minus `model`, which each target sets for itself. */
export type ChatBody = Readonly<Record<string, unknown>>;

export interface UpstreamCall {
  readonly target: Target;
  readonly body: ChatBody;
  readonly timeoutMs: number;
}

export type UpstreamFailure = 'rate_limited' | 'unavailable' | 'timeout' | 'rejected';

export type UpstreamResult =
  | {
      readonly kind: 'ok';
      readonly body: Readonly<Record<string, unknown>>;
      /** Undefined when the provider sent no usable token counts. */
      readonly usage: { readonly prompt: number; readonly completion: number } | undefined;
    }
  | {
      readonly kind: 'failed';
      readonly failure: UpstreamFailure;
      readonly status: number;
      readonly message: string;
    };

export interface Upstream {
  call(req: UpstreamCall): Promise<UpstreamResult>;
}

export interface KeyStore {
  findByHash(hash: string): Promise<VirtualKey | undefined>;
}

export type Admission =
  | { readonly kind: 'admitted'; readonly reservationId: string }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly kind: 'budget_exhausted' };

/** Budget and rate limit, both enforced in Postgres (REQ-123, REQ-124, REQ-129). */
export interface Meter {
  admit(req: {
    readonly key: VirtualKey;
    readonly reservationId: string;
    readonly holdMicros: bigint;
    readonly holdForMs: number;
  }): Promise<Admission>;
  /** Charges the real cost, capped at the hold. False when the sweeper expired it first. */
  settle(reservationId: string, actualMicros: bigint): Promise<boolean>;
}

export interface RequestRow {
  readonly id: string;
  readonly keyId: string | null;
  readonly alias: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly status: number;
  readonly errorCode: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly costMicros: bigint;
  readonly fallback: boolean;
  readonly latencyMs: number;
  readonly idempotencyKey: string | null;
  readonly traceId: string | null;
  readonly otelTraceId: string | null;
}

export interface RequestLog {
  write(row: RequestRow): Promise<void>;
}

export interface GatewayLog {
  warn(fields: Readonly<Record<string, unknown>>, msg: string): void;
}
