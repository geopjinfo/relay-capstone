// Per-connection health and circuit breaker (REQ-421, D-1782). In memory and per process: a
// breaker that forgets on restart only costs one more run of failures before it trips again.

/**
 * `refused` is a 4xx: the provider answered. `neutral` says nothing about the provider: refused
 * here before any call, or cut short by the caller's own deadline.
 */
export type CallOutcome = 'ok' | 'failed' | 'refused' | 'neutral';
export type BreakerState = 'closed' | 'open' | 'half_open';
/** What a caller may do now: call, skip, or make the one trial call after a cool-down. */
export type Admission = 'closed' | 'open' | 'trial';

export interface HealthSettings {
  /** Off: nothing is ever skipped, but calls are still counted. */
  readonly trip: boolean;
  readonly failures: number;
  readonly coolDownMs: number;
  readonly windowMs: number;
  readonly maxConnections?: number;
  readonly maxSamples?: number;
}

export interface ConnectionHealthEntry {
  readonly connectionId: string;
  readonly state: BreakerState;
  readonly consecutiveFailures: number;
  readonly retryInMs: number | null;
  readonly window: {
    readonly calls: number;
    readonly failures: number;
    readonly errorRate: number | null;
    readonly p50Ms: number | null;
    readonly p95Ms: number | null;
  };
}

export interface ConnectionHealthSnapshot {
  readonly breaker: boolean;
  readonly windowMs: number;
  readonly connections: readonly ConnectionHealthEntry[];
}

interface Entry {
  readonly workspaceId: string;
  readonly connectionId: string;
  consecutive: number;
  /** When the breaker opened; undefined while closed. */
  openedAt: number | undefined;
  /** Until when the trial call out may still report: its own timeout plus a cool-down. */
  trialUntil: number | undefined;
  /** Oldest first. Numbers, not objects, to keep the heap small; a failure's latency is negative. */
  readonly times: number[];
  readonly latencies: number[];
}

/** The window a connection's error rate and latency are read over. */
export const HEALTH_WINDOW_MS = 300_000;
const MAX_CONNECTIONS = 2_000;
const MAX_SAMPLES = 500;

/** Nearest-rank percentile over sorted values. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null;
}

export function createConnectionHealth(settings: HealthSettings, now: () => number) {
  const maxConnections = settings.maxConnections ?? MAX_CONNECTIONS;
  const maxSamples = settings.maxSamples ?? MAX_SAMPLES;
  // Map order is insertion order: re-inserting on use keeps the least recently used first.
  const entries = new Map<string, Entry>();
  const keyOf = (workspaceId: string, connectionId: string) =>
    `${workspaceId}\u0000${connectionId}`;

  function touch(workspaceId: string, connectionId: string): Entry {
    const key = keyOf(workspaceId, connectionId);
    const found = entries.get(key);
    if (found !== undefined) {
      entries.delete(key);
      entries.set(key, found);
      return found;
    }
    const entry: Entry = {
      workspaceId,
      connectionId,
      consecutive: 0,
      openedAt: undefined,
      trialUntil: undefined,
      times: [],
      latencies: [],
    };
    entries.set(key, entry);
    for (const oldest of entries.keys()) {
      if (entries.size <= maxConnections) break;
      entries.delete(oldest);
    }
    return entry;
  }

  function stateOf(entry: Entry, at: number): BreakerState {
    if (!settings.trip || entry.openedAt === undefined) return 'closed';
    return entry.trialUntil !== undefined && at < entry.trialUntil ? 'half_open' : 'open';
  }

  /** Drops samples older than the window, and the oldest past the cap. */
  function prune(entry: Entry, at: number) {
    let drop = 0;
    while (drop < entry.times.length && at - (entry.times[drop] ?? at) >= settings.windowMs) {
      drop += 1;
    }
    drop = Math.max(drop, entry.times.length - maxSamples);
    if (drop > 0) {
      entry.times.splice(0, drop);
      entry.latencies.splice(0, drop);
    }
  }

  return {
    /** `callMs` is the longest the call may take, so a slow trial isn't taken for a lost one. */
    allow(workspaceId: string, connectionId: string, callMs: number): Admission {
      const entry = entries.get(keyOf(workspaceId, connectionId));
      if (entry === undefined) return 'closed';
      const at = now();
      const state = stateOf(entry, at);
      if (state === 'closed') return 'closed';
      if (state === 'half_open') return 'open';
      // A trial past its time never reported (its call threw), so another may go at once.
      const lost = entry.trialUntil !== undefined;
      if (!lost && at - (entry.openedAt ?? at) < settings.coolDownMs) return 'open';
      touch(workspaceId, connectionId).trialUntil = at + callMs + settings.coolDownMs;
      return 'trial';
    },

    /** `trial` is true for the call `allow` handed the trial to. */
    record(
      workspaceId: string,
      connectionId: string,
      outcome: CallOutcome,
      latencyMs: number,
      trial: boolean,
    ) {
      const entry = touch(workspaceId, connectionId);
      const at = now();
      // Only while the breaker still holds a trial out: a breaker closed meanwhile by another
      // call's answer, or a fresh entry after eviction, takes this as an ordinary call.
      trial = trial && entry.openedAt !== undefined && entry.trialUntil !== undefined;
      if (trial) entry.trialUntil = undefined;
      if (outcome === 'neutral') return;
      const ms = Math.max(0, Math.round(latencyMs));
      entry.times.push(at);
      entry.latencies.push(outcome === 'failed' ? -ms - 1 : ms);
      prune(entry, at);
      if (outcome === 'failed') {
        entry.consecutive += 1;
        // A failed trial opens it again from now. A late failure from a call that went out before
        // it opened leaves the cool-down alone.
        if (trial || (entry.openedAt === undefined && entry.consecutive >= settings.failures)) {
          entry.openedAt = at;
        }
        return;
      }
      // A 4xx means the provider answered: it's up, whatever it thought of the request.
      entry.consecutive = 0;
      entry.openedAt = undefined;
      entry.trialUntil = undefined;
    },

    snapshot(workspaceId: string): ConnectionHealthSnapshot {
      const at = now();
      const connections: ConnectionHealthEntry[] = [];
      for (const entry of entries.values()) {
        if (entry.workspaceId !== workspaceId) continue;
        prune(entry, at);
        const calls = entry.times.length;
        const failures = entry.latencies.filter((ms) => ms < 0).length;
        const sorted = entry.latencies.map((ms) => (ms < 0 ? -ms - 1 : ms)).sort((a, b) => a - b);
        const state = stateOf(entry, at);
        connections.push({
          connectionId: entry.connectionId,
          state,
          consecutiveFailures: entry.consecutive,
          retryInMs:
            state !== 'open' || entry.openedAt === undefined
              ? null
              : entry.trialUntil !== undefined
                ? 0
                : Math.max(0, Math.ceil(settings.coolDownMs - (at - entry.openedAt))),
          window: {
            calls,
            failures,
            errorRate: calls === 0 ? null : failures / calls,
            p50Ms: percentile(sorted, 0.5),
            p95Ms: percentile(sorted, 0.95),
          },
        });
      }
      connections.sort((a, b) =>
        a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0,
      );
      return { breaker: settings.trip, windowMs: settings.windowMs, connections };
    },
  };
}

export type ConnectionHealth = ReturnType<typeof createConnectionHealth>;
