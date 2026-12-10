import type { AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource, AuthTrail } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';

export type { AuthTrail };

export const NO_TRAIL: AuthTrail = { requestId: null, traceId: null };

/**
 * A signed-in user's row comes from the console. A refused sign-in has proved no identity, so it
 * is the system's record of an anonymous attempt; the account it aimed at is its target.
 */
export function authSource(trail: AuthTrail, userId: string | null): AuditSource {
  return userId === null
    ? { actorType: 'system', actorId: null, channel: 'console', ...trail }
    : { actorType: 'user', actorId: userId, channel: 'console', ...trail };
}

/** What a refused sign-in leaves in the audit log (REQ-215, D-303). */
export interface AuthRefusal {
  readonly outcome: 'failure' | 'denied';
  readonly method: 'local' | 'oidc' | 'saml';
  readonly reason: string;
  /** The first 16 hex of the email's SHA-256; never the email. */
  readonly accountRef?: string;
  readonly userId?: string;
  readonly locked?: boolean;
}

/**
 * Anyone can send these, at any rate, so they are sampled: an append-only table must not be a
 * way to fill the disk. The log line and counter still see every one (REQ-216).
 */
export type SampledKind =
  'login_throttled' | 'unknown_email' | 'oidc_refused' | 'oidc_refused_known';

export interface AuthSampler {
  /** Whether to write this one, and how many of its kind were skipped since the last written. */
  take(kind: SampledKind): { readonly write: boolean; readonly skipped: number };
}

/** At most `perWindow` rows of each kind per window on one api process. */
export function createAuthSampler(opts: {
  readonly perWindow: number;
  readonly windowMs: number;
  readonly now?: () => number;
}): AuthSampler {
  const now = opts.now ?? Date.now;
  const state = new Map<SampledKind, { start: number; written: number; skipped: number }>();
  return {
    take(kind) {
      const t = now();
      let s = state.get(kind);
      if (s === undefined || t - s.start >= opts.windowMs) {
        s = { start: t, written: 0, skipped: s?.skipped ?? 0 };
        state.set(kind, s);
      }
      if (s.written >= opts.perWindow) {
        s.skipped += 1;
        return { write: false, skipped: s.skipped };
      }
      s.written += 1;
      const skipped = s.skipped;
      s.skipped = 0;
      return { write: true, skipped };
    },
  };
}

/** Ten of each kind a minute: enough to see an attack begin, never enough to matter on disk. */
export const DEFAULT_AUTH_SAMPLER = { perWindow: 10, windowMs: 60_000 } as const;

/** One refused sign-in's row, in its own short transaction's audit writer. */
export async function recordRefusal(
  audit: Pick<AuditRepository, 'append'>,
  trail: AuthTrail,
  refusal: AuthRefusal,
  skipped: number,
): Promise<void> {
  const summary: Record<string, unknown> = { method: refusal.method, reason: refusal.reason };
  if (refusal.accountRef !== undefined) summary.account_ref = refusal.accountRef;
  if (refusal.locked === true) summary.locked = true;
  if (skipped > 0) summary.unsampled_before = skipped;
  await audit.append({
    ...authSource(trail, null),
    area: 'auth',
    action: 'login',
    targetType: refusal.userId === undefined ? null : 'user',
    targetId: refusal.userId ?? null,
    outcome: refusal.outcome,
    summary,
  });
}

export type RefusalWriter = (trail: AuthTrail, refusal: AuthRefusal, kind?: SampledKind) => void;

/** Refusal writes still running, so shutdown can let them land before the pool closes. */
export interface InFlight {
  add(write: Promise<void>): void;
  drain(): Promise<void>;
}

export function createInFlight(): InFlight {
  const pending = new Set<Promise<void>>();
  return {
    add(write) {
      pending.add(write);
      void write.finally(() => pending.delete(write));
    },
    async drain() {
      await Promise.allSettled([...pending]);
    },
  };
}

/**
 * Writes refusal rows after the answer, never before it (D-303). Awaiting the insert would make
 * a known account's 401 one durable commit slower than an unknown email's once the latter's
 * sample is used up, which tells the two apart; and a failed insert must not turn a 401 into a
 * 503 or lose the refusal's log line. Each row is its own short transaction.
 */
export function createRefusalWriter(deps: {
  readonly uow: UnitOfWork<{ readonly audit: Pick<AuditRepository, 'append'> }>;
  readonly sampler: AuthSampler;
  readonly log?: { warn(obj: object, msg: string): void } | undefined;
  readonly inFlight?: InFlight | undefined;
}): RefusalWriter {
  return (trail, refusal, kind) => {
    const taken = kind === undefined ? { write: true, skipped: 0 } : deps.sampler.take(kind);
    if (!taken.write) return;
    const write = deps.uow
      .transaction(async ({ audit }) => {
        await recordRefusal(audit, trail, refusal, taken.skipped);
        return { ok: true };
      })
      .then(
        () => undefined,
        (err: unknown) => {
          deps.log?.warn({ err, unsampled: taken.skipped }, 'auth audit row not written');
        },
      );
    deps.inFlight?.add(write);
  };
}

/** A successful sign-in, last in the transaction that opens its session. */
export function recordSignIn(
  audit: Pick<AuditRepository, 'append'>,
  trail: AuthTrail,
  userId: string,
  summary: Readonly<Record<string, unknown>>,
): Promise<void> {
  return recordAudit(audit, authSource(trail, userId), {
    area: 'auth',
    action: 'login',
    targetType: 'user',
    targetId: userId,
    summary,
  });
}
