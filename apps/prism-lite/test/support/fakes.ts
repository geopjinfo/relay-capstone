import type { VirtualKey } from '../../src/domain/keys.js';
import { hashKey, RELAY_KEY_POLICY } from '../../src/domain/keys.js';
import type {
  Admission,
  CachedReply,
  ResponseCache,
  KeyStore,
  Meter,
  RequestLog,
  RequestRow,
  StreamEvent,
  StreamingUpstream,
  Upstream,
  UpstreamCall,
  UpstreamFailure,
  UpstreamResult,
  UpstreamStreamCall,
} from '../../src/services/ports.js';
import { StreamFailure } from '../../src/clients/upstream-stream.js';

export const KEY = 'pk_test_0123456789abcdef0123456789abcdef';

export const VKEY: VirtualKey = {
  id: 'k1',
  enabled: true,
  allowedModels: ['fast', 'smart'],
  rpmLimit: 10,
  monthlyBudgetMicros: 1_000_000n,
  policy: RELAY_KEY_POLICY,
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
  /** `lost-reply`: the first settle commits but throws, so the retry finds no hold. */
  settleResult: boolean | 'throw' | 'throw-once' | 'lost-reply' = true,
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
      if (
        (settleResult === 'throw-once' || settleResult === 'lost-reply') &&
        settles.length === 1
      ) {
        return Promise.reject(new Error('connection lost'));
      }
      return Promise.resolve(settleResult !== false && settleResult !== 'lost-reply');
    },
    reservationStatus() {
      if (settleResult === 'lost-reply') return Promise.resolve('settled');
      return Promise.resolve(settleResult === false ? 'expired' : undefined);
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
  readonly gets: { entryHash: string; keyId: string }[];
  readonly puts: { entryHash: string; ttlMs: number }[];
}

/**
 * An in-memory cache. Lookups go by hash alone, unlike the repository, so a test proves the
 * gateway's own key scoping. `fail` makes every read or every write reject.
 */
export function fakeCache(fail?: 'get' | 'put'): FakeCache {
  const entries = new Map<string, CachedReply>();
  const gets: FakeCache['gets'] = [];
  const puts: FakeCache['puts'] = [];
  return {
    entries,
    gets,
    puts,
    get(entryHash, keyId) {
      gets.push({ entryHash, keyId });
      if (fail === 'get') return Promise.reject(new Error('relation "prism.cache" does not exist'));
      return Promise.resolve(entries.get(entryHash));
    },
    put(entry, ttlMs) {
      puts.push({ entryHash: entry.entryHash, ttlMs });
      if (fail === 'put') return Promise.reject(new Error('connection lost'));
      entries.set(entry.entryHash, entry);
      return Promise.resolve();
    },
  };
}

export type StreamScript =
  | UpstreamResult
  | {
      readonly events: readonly Record<string, unknown>[];
      /** Thrown after the events, as a stream that broke mid-way. */
      readonly breakWith?: UpstreamFailure;
      /** After the events, wait until cancelled instead of ending. */
      readonly hang?: boolean;
    };

export interface ScriptedStreamer extends StreamingUpstream {
  readonly calls: UpstreamStreamCall[];
  /** How many opened streams were cancelled. */
  cancels: number;
}

/** Opens each stream from the next script; a failed script fails before the first event. */
export function scriptedStreamer(scripts: readonly StreamScript[]): ScriptedStreamer {
  const calls: UpstreamStreamCall[] = [];
  const self: ScriptedStreamer = {
    calls,
    cancels: 0,
    stream(req) {
      calls.push(req);
      const s = scripts[calls.length - 1];
      if (s === undefined) throw new Error('no scripted stream left');
      if ('kind' in s) {
        if (s.kind === 'failed') return Promise.resolve(s);
        throw new Error('scripted streams take events');
      }
      const [first, ...later] = s.events.map((data) => ({ raw: JSON.stringify(data), data }));
      if (first === undefined) throw new Error('a scripted stream needs a first event');
      let cancelled = false;
      let wake: () => void = () => undefined;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        self.cancels += 1;
        wake();
      };
      async function* rest(): AsyncGenerator<StreamEvent> {
        try {
          for (const e of later) {
            await Promise.resolve();
            if (cancelled) throw new StreamFailure('unavailable', 'cancelled');
            yield e;
          }
          if (s !== undefined && !('kind' in s) && s.breakWith !== undefined) {
            throw new StreamFailure(s.breakWith, `mock ${s.breakWith}`);
          }
          if (s !== undefined && !('kind' in s) && s.hang === true && !cancelled) {
            await new Promise<void>((r) => (wake = r));
            throw new StreamFailure('unavailable', 'cancelled');
          }
        } finally {
          cancel();
        }
      }
      return Promise.resolve({ kind: 'open', first, rest: rest(), cancel });
    },
  };
  return self;
}

export const delta = (content: string): Record<string, unknown> => ({
  choices: [{ index: 0, delta: { content } }],
});
export const usageChunk = (prompt: number, completion: number): Record<string, unknown> => ({
  choices: [],
  usage: { prompt_tokens: prompt, completion_tokens: completion },
});
