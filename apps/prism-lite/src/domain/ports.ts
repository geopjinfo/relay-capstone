import type { Target } from './aliases.js';
import type { VirtualKey } from './keys.js';
import type { Price } from './prices.js';
import type { UpstreamCall, UpstreamResult } from './upstream.js';

export type {
  ChatBody,
  ProviderApi,
  UpstreamCall,
  UpstreamFailure,
  UpstreamResult,
} from './upstream.js';

/** The alias chains and prices the gateway serves, read once at start (REQ-521). */
export interface Catalog {
  readonly routes: Readonly<Record<string, readonly Target[]>>;
  readonly prices: Readonly<Record<string, Price>>;
}

export interface Upstream {
  call(req: UpstreamCall): Promise<UpstreamResult>;
}

export interface UpstreamStreamCall extends UpstreamCall {
  /** Most time allowed between one event and the next, once the first has arrived. */
  readonly idleMs: number;
  /** Most time the whole stream may take, from the request. */
  readonly maxMs: number;
  /** The client's own abort, such as a disconnect. */
  readonly signal: AbortSignal;
}

/** One SSE data event: the payload as sent, and parsed. */
export interface StreamEvent {
  readonly raw: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** Open once the first event arrived: until then a failure can still move to the next target. */
export type UpstreamStreamResult =
  | {
      readonly kind: 'open';
      readonly first: StreamEvent;
      /** The later events up to `[DONE]`; throws a StreamFailure if the stream breaks. */
      readonly rest: AsyncIterable<StreamEvent>;
      /** Closes the upstream request; safe to call more than once or after the end. */
      readonly cancel: () => void;
    }
  | Extract<UpstreamResult, { kind: 'failed' }>;

export interface StreamingUpstream {
  stream(req: UpstreamStreamCall): Promise<UpstreamStreamResult>;
}

/** An external key as the admin list shows it: never its hash (REQ-423). */
export interface ExternalKeyView {
  readonly id: string;
  readonly label: string;
  readonly routes: readonly string[];
  readonly rpmLimit: number;
  readonly monthlyBudgetMicros: bigint;
  readonly spentMicros: bigint;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface NewExternalKey {
  readonly id: string;
  readonly workspaceId: string;
  readonly keyHash: string;
  readonly label: string;
  readonly routes: readonly string[];
  readonly rpmLimit: number;
  readonly monthlyBudgetMicros: bigint;
}

/** Minting, listing and revoking keys for apps outside Relay (REQ-423). */
export interface ExternalKeyRepository {
  /**
   * Inserts the key unless the workspace already holds MAX_ACTIVE_EXTERNAL_KEYS unrevoked ones.
   * The database function counts and inserts under a per-workspace advisory lock, so two mints
   * can't both pass the limit.
   */
  insert(key: NewExternalKey): Promise<ExternalKeyView | 'key_limit'>;
  /** At most EXTERNAL_LIST_LIMIT keys: active ones first, then newest first. */
  list(workspaceId: string): Promise<readonly ExternalKeyView[]>;
  /** Undefined when the workspace has no such key; revoking twice keeps the first time. */
  revoke(workspaceId: string, id: string): Promise<ExternalKeyView | undefined>;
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
  /** Charges the cost once. Workspace provider calls can charge past the hold or its expiry. */
  settle(reservationId: string, actualMicros: bigint, fullCost?: boolean): Promise<boolean>;
  /**
   * Where a reservation ended up, or undefined when there is no such row. After a settle whose
   * reply was lost, this tells a commit that landed from a hold the sweeper took (REQ-529).
   */
  reservationStatus(reservationId: string): Promise<string | undefined>;
}

export interface RequestRow {
  readonly id: string;
  readonly workspaceId: string | null;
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
  /** Served from the exact-match cache: no upstream call, no hold, no cost (REQ-280). */
  readonly cacheHit: boolean;
  /** hit: served from the cache; miss: looked up and called upstream; bypass: never looked up. */
  readonly cache: CacheOutcome;
  /** Why the route was chosen when the gateway chose it (`auto`); null when the caller named it. */
  readonly routeReason: string | null;
  /** Upstream calls started, fallbacks included. */
  readonly attempts: number;
  /** What the ledger took when settled, else 0 (REQ-529). */
  readonly chargedMicros: bigint;
  readonly chargeStatus: ChargeStatus;
  /** Answered from the replay store: no upstream call, no hold, no cost (REQ-570). */
  readonly replayed: boolean;
}

export type CacheOutcome = 'hit' | 'miss' | 'bypass';
/**
 * none: no hold was taken; settled: the ledger charged `chargedMicros`; expired: the sweeper
 * released the hold first; failed: the settle failed twice, so the sweeper will release it.
 */
export type ChargeStatus = 'none' | 'settled' | 'expired' | 'failed';

export interface RequestLog {
  write(row: RequestRow): Promise<void>;
}

/** Where a page of the log ends: the last row's time (UTC, microseconds) and id. */
export interface RequestCursor {
  readonly at: string;
  readonly id: string;
}

/** The admin search's filters, combined with AND (REQ-419). */
export interface RequestSearch {
  readonly workspaceId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly route?: string;
  readonly connection?: string;
  readonly model?: string;
  readonly status?: number;
  readonly fallback?: boolean;
  readonly traceId?: string;
  readonly runId?: string;
  /** Only with runId: one step's calls. */
  readonly stepSeq?: number;
  readonly cursor?: RequestCursor;
  readonly limit: number;
}

/**
 * A log row as search reads it; never any prompt or response content. REQ-529's columns are null
 * on rows logged before them.
 */
export interface StoredRequest extends Omit<
  RequestRow,
  | 'workspaceId'
  | 'costMicros'
  | 'cache'
  | 'routeReason'
  | 'attempts'
  | 'chargedMicros'
  | 'chargeStatus'
> {
  /** UTC with microseconds, so a cursor built from it keeps the row order. */
  readonly createdAt: string;
  readonly costMicros: string;
  readonly cache: CacheOutcome | null;
  readonly routeReason: string | null;
  readonly attempts: number | null;
  readonly chargedMicros: string | null;
  readonly chargeStatus: ChargeStatus | null;
}

export type UsageGroupBy = 'key' | 'model' | 'provider';

export interface UsageQuery {
  /** Inclusive, RFC 3339. */
  readonly from: string;
  /** Exclusive, RFC 3339. */
  readonly to: string;
  readonly groupBy: UsageGroupBy;
}

/** Sums over a set of log rows. Money and token sums are strings, so no JSON number rounds them. */
export interface UsageSums {
  readonly requests: number;
  readonly errors: number;
  readonly fallbacks: number;
  /** Every call served from the cache, older rows included (cache_hit). */
  readonly cacheHits: number;
  /** Calls that recorded a hit or a miss (REQ-529), and of those the hits: the rate's terms. */
  readonly cacheLookups: number;
  readonly cacheLookupHits: number;
  readonly promptTokens: string;
  readonly completionTokens: string;
  readonly costMicros: string;
  /** Settled charges only (REQ-529). */
  readonly chargedMicros: string;
}

export interface UsageGroup extends UsageSums {
  /** The key id, model or provider; null for calls that had none (refused before routing). */
  readonly group: string | null;
}

export interface UsageReport {
  /** Costliest first; at most USAGE_GROUP_LIMIT, with `truncated` set when there were more. */
  readonly groups: readonly UsageGroup[];
  readonly totals: UsageSums;
  readonly truncated: boolean;
}

export interface RequestFinder {
  /** Newest first by time, then id; at most `limit` rows. */
  search(q: RequestSearch): Promise<readonly StoredRequest[]>;
  usage(q: UsageQuery): Promise<UsageReport>;
}

export interface GatewayLog {
  /** The `auto` route decision (REQ-527) and one line per upstream attempt (REQ-522). */
  info(fields: Readonly<Record<string, unknown>>, msg: string): void;
  warn(fields: Readonly<Record<string, unknown>>, msg: string): void;
}

/** A stored answer, scoped to the virtual key that paid for it (REQ-280). */
export interface CachedReply {
  /** SHA-256 hex over the key id, alias, max_tokens and the canonical body. */
  readonly entryHash: string;
  readonly keyId: string;
  readonly provider: string;
  readonly model: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  /** The workspace route version that answered, kept on replay entries only (REQ-570). */
  readonly routeVersion?: number;
}

export interface ResponseCache {
  /** The live entry for this hash owned by this key, or undefined. */
  get(entryHash: string, keyId: string): Promise<CachedReply | undefined>;
  /** Stores or replaces the entry; it expires ttlMs from the database's now(). */
  put(entry: CachedReply, ttlMs: number): Promise<void>;
}

export interface CaptureSettings {
  readonly enabled: boolean;
  readonly retentionDays: number;
}

/** Prompt and answer text kept for one logged call, with secret references masked (REQ-419). */
export interface CapturedBody {
  readonly requestId: string;
  /** The workspace whose switch allowed the capture; only that workspace can read it back. */
  readonly workspaceId: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly answer: string | null;
}

export interface CaptureStore {
  /** One workspace's switch; a workspace with no row has capture off. */
  settings(workspaceId: string): Promise<CaptureSettings>;
  /** Written after the call's log row; a second write for the same call is ignored. */
  write(body: CapturedBody): Promise<void>;
  /** Deletes up to `limit` bodies past the retention or without a log row; returns how many. */
  purge(limit: number): Promise<number>;
}

/**
 * A workspace's capture row as an admin sees it (REQ-424); `updatedAt` is UTC with microseconds,
 * and null for a workspace that never changed it.
 */
export interface CaptureSettingsView extends CaptureSettings {
  readonly updatedAt: string | null;
}

export interface CaptureChange {
  readonly enabled?: boolean;
  readonly retentionDays?: number;
}

/** One call's stored text, for an admin who asked for it by id (REQ-424). */
export interface StoredBody extends CapturedBody {
  readonly createdAt: string;
}

/** The admin side of capture; the Relay api is its one caller (ADR-0006). */
export interface CaptureAdmin {
  view(workspaceId: string): Promise<CaptureSettingsView>;
  /** Applies the change under a row lock, creating the row first, and returns before and after. */
  update(
    workspaceId: string,
    change: CaptureChange,
  ): Promise<{
    readonly before: CaptureSettingsView;
    readonly after: CaptureSettingsView;
  }>;
  /**
   * Deletes the workspace's row, and with it its bodies, only while its `updatedAt` is still the
   * given one: how the api takes back a first change it could not audit. True when it was deleted.
   */
  remove(workspaceId: string, updatedAt: string): Promise<boolean>;
  /** The workspace's stored text for one call, or undefined when none was kept or it was purged. */
  content(workspaceId: string, requestId: string): Promise<StoredBody | undefined>;
}
