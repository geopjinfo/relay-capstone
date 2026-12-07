import { describe, expect, it } from 'vitest';
import { createTeamsBotTokens, teamsTokenUrl } from '../../../src/services/teams-bot-token.js';

function world(expiresInSeconds = 3_600) {
  let clock = 0;
  let n = 0;
  let release: (() => void) | null = null;
  const tokens = createTeamsBotTokens({
    timeoutMs: 1_000,
    now: () => clock,
    fetchToken: async () => {
      n += 1;
      const issued = `t${String(n)}`;
      if (release !== null) await new Promise<void>((r) => (release = r));
      return { accessToken: issued, expiresInSeconds };
    },
  });
  return {
    tokens,
    fetched: () => n,
    advance: (ms: number) => {
      clock += ms;
    },
    hold: () => {
      release = () => undefined;
    },
    let: () => {
      const r = release;
      release = null;
      r?.();
    },
  };
}

describe('Teams bot token (REQ-462)', () => {
  it('REQ-462: one token is kept until 5 minutes before it ends, then fetched again', async () => {
    const w = world();
    expect(await w.tokens.get()).toBe('t1');
    w.advance(54 * 60_000);
    expect(await w.tokens.get()).toBe('t1');
    w.advance(60_001);
    expect(await w.tokens.get()).toBe('t2');
    expect(w.fetched()).toBe(2);
  });

  it('REQ-462: callers waiting together share one fetch', async () => {
    const w = world();
    w.hold();
    const both = Promise.all([w.tokens.get(), w.tokens.get()]);
    await Promise.resolve();
    w.let();
    expect(await both).toEqual(['t1', 't1']);
    expect(w.fetched()).toBe(1);
  });

  it('REQ-462: a token the Connector refused is dropped, and only that one', async () => {
    const w = world();
    expect(await w.tokens.get()).toBe('t1');
    w.tokens.drop('stale');
    expect(await w.tokens.get()).toBe('t1');
    w.tokens.drop('t1');
    expect(await w.tokens.get()).toBe('t2');
  });

  it('REQ-462: a fetch that fails, even at once, is tried again on the next send', async () => {
    let n = 0;
    const tokens = createTeamsBotTokens({
      timeoutMs: 1_000,
      fetchToken: () => {
        n += 1;
        if (n === 1) throw new Error('thrown before any promise');
        if (n === 2) return Promise.reject(new Error('refused'));
        return Promise.resolve({ accessToken: 'ok', expiresInSeconds: 3_600 });
      },
    });
    await expect(tokens.get()).rejects.toThrow('thrown before any promise');
    await expect(tokens.get()).rejects.toThrow('refused');
    expect(await tokens.get()).toBe('ok');
  });

  it('REQ-462: a token shorter than 10 minutes is kept for half its life', async () => {
    const w = world(120);
    expect(await w.tokens.get()).toBe('t1');
    w.advance(59_000);
    expect(await w.tokens.get()).toBe('t1');
    w.advance(2_000);
    expect(await w.tokens.get()).toBe('t2');
  });

  it('REQ-462: a shutdown gives up the token fetch', async () => {
    let seen: AbortSignal | undefined;
    const tokens = createTeamsBotTokens({
      timeoutMs: 60_000,
      fetchToken: (signal) => {
        seen = signal;
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        });
      },
    });
    const stop = new AbortController();
    const pending = tokens.get(stop.signal);
    await Promise.resolve();
    stop.abort();
    await expect(pending).rejects.toThrow('aborted');
    expect(seen?.aborted).toBe(true);
  });

  it("REQ-462: the token is asked of the bot's own tenant", () => {
    expect(teamsTokenUrl('11111111-2222-3333-4444-555555555555')).toBe(
      'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token',
    );
  });
});
