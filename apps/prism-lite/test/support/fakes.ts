import type { VirtualKey } from '../../src/domain/keys.js';
import { hashKey } from '../../src/domain/keys.js';
import type {
  Admission,
  CachedReply,
  ResponseCache,
  KeyStore,
  Meter,
  RequestLog,
  RequestRow,
  Upstream,
  UpstreamCall,
  UpstreamResult,
} from '../../src/services/ports.js';

export const KEY = 'pk_test_0123456789abcdef0123456789abcdef';

export const VKEY: VirtualKey = {
  id: 'k1',
  enabled: true,
  allowedModels: ['fast', 'smart'],
  rpmLimit: 10,
  monthlyBudgetMicros: 1_000_000n,
};

export function fakeKeys(keys: Readonly<Record<string, VirtualKey>> = { [KEY]: VKEY }): KeyStore {
  const byHash = new Map(Object.entries(keys).map(([k, v]) => [hashKey(k), v]));
  return { findByHash: (h) => Promise.resolve(byHash.get(h)) };
}

export interface FakeMeter extends Meter {
  readonly admits: { holdMicros: bigint; holdForMs: number; reservationId: string }[];
  readonly settles: { reservationId: string; actualMicros: bigint }[];
}

export function fakeMeter(
  answer: Admission['kind'] = 'admitted',
  settleResult: boolean | 'throw' | 'throw-once' = true,
): FakeMeter {
  const admits: FakeMeter['admits'] = [];
  const settles: FakeMeter['settles'] = [];
  return {
    admits,
    settles,
    admit(req) {
      admits.push({
        holdMicros: req.holdMicros,
        holdForMs: req.holdForMs,
        reservationId: req.reservationId,
      });
      if (answer === 'rate_limited') {
        return Promise.resolve({ kind: 'rate_limited', retryAfterSeconds: 12 });
      }
      if (answer === 'budget_exhausted') return Promise.resolve({ kind: 'budget_exhausted' });
      return Promise.resolve({ kind: 'admitted', reservationId: req.reservationId });
    },
    settle(reservationId, actualMicros) {
      settles.push({ reservationId, actualMicros });
      if (settleResult === 'throw') return Promise.reject(new Error('connection lost'));
      if (settleResult === 'throw-once' && settles.length === 1) {
        return Promise.reject(new Error('connection lost'));
      }
      return Promise.resolve(settleResult !== false);
    },
  };
}

export interface ScriptedUpstream extends Upstream {
  readonly calls: UpstreamCall[];
}

/** Answers each call with the next scripted result; `advance` moves the fake clock first. */
export function scriptedUpstream(
  results: readonly UpstreamResult[],
  advance?: (ms: number) => void,
  costMs = 0,
): ScriptedUpstream {
  const calls: UpstreamCall[] = [];
  return {
    calls,
    call(req) {
      calls.push(req);
      advance?.(costMs);
      const r = results[calls.length - 1];
      if (r === undefined) throw new Error('no scripted result left');
      return Promise.resolve(r);
    },
  };
}

export const ok = (completion = 'hi', promptTokens = 10, completionTokens = 5): UpstreamResult => ({
  kind: 'ok',
  body: {
    id: 'cmpl-1',
    object: 'chat.completion',
    choices: [
      { index: 0, message: { role: 'assistant', content: completion }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
  },
  usage: { prompt: promptTokens, completion: completionTokens },
});

/** A 200 with no usable token counts. */
export const okNoUsage = (): UpstreamResult => ({
  kind: 'ok',
  body: { choices: [{ index: 0, message: { role: 'assistant', content: 'x' } }] },
  usage: undefined,
});

export const failed = (
  failure: 'rate_limited' | 'unavailable' | 'timeout' | 'rejected',
  status = 503,
): UpstreamResult => ({ kind: 'failed', failure, status, message: `mock ${failure}` });

export function memoryLog(): RequestLog & { readonly rows: RequestRow[] } {
  const rows: RequestRow[] = [];
  return {
    rows,
    write(row) {
      rows.push(row);
      return Promise.resolve();
    },
  };
}

export interface FakeCache extends ResponseCache {
  readonly entries: Map<string, CachedReply>;
  readonly puts: { keyHash: string; ttlMs: number }[];
}

/** An in-memory cache; `fail` makes every put reject, to prove a lost write never fails a reply. */
export function fakeCache(fail = false): FakeCache {
  const entries = new Map<string, CachedReply>();
  const puts: FakeCache['puts'] = [];
  return {
    entries,
    puts,
    get(keyHash, keyId) {
      const hit = entries.get(keyHash);
      return Promise.resolve(hit?.keyId === keyId ? hit : undefined);
    },
    put(entry, ttlMs) {
      puts.push({ keyHash: entry.keyHash, ttlMs });
      if (fail) return Promise.reject(new Error('connection lost'));
      entries.set(entry.keyHash, entry);
      return Promise.resolve();
    },
  };
}
