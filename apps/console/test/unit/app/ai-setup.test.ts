import { describe, expect, it } from 'vitest';
import { connectionNamer } from '../../../src/app/ai-routes.js';
import {
  aiProviderMissing,
  readTestedRoute,
  routeTestText,
  setupSteps,
  writeTestedRoute,
} from '../../../src/app/ai-setup.js';

const states = (facts: Parameters<typeof setupSteps>[0]) => setupSteps(facts).map((s) => s.state);

describe('REQ-426: AI setup step helpers', () => {
  it('REQ-426: each step is done on its own facts and only the first open one is next', () => {
    expect(states({ liveConnections: 0, defaultRoute: null, testedRoute: null })).toEqual([
      'next',
      'later',
      'later',
    ]);
    expect(states({ liveConnections: 2, defaultRoute: null, testedRoute: null })).toEqual([
      'done',
      'next',
      'later',
    ]);
    // A default picked before the key was added still counts; the key is what's next.
    expect(states({ liveConnections: 0, defaultRoute: 'fast', testedRoute: null })).toEqual([
      'next',
      'done',
      'later',
    ]);
    // A test of another route doesn't count once the default changes.
    expect(states({ liveConnections: 1, defaultRoute: 'fast', testedRoute: 'old' })).toEqual([
      'done',
      'done',
      'next',
    ]);
    expect(states({ liveConnections: 1, defaultRoute: 'fast', testedRoute: 'fast' })).toEqual([
      'done',
      'done',
      'done',
    ]);
  });

  it('REQ-426: a test outcome reads as one line naming the connection, the time and the answer or code', () => {
    const name = connectionNamer([{ id: 'c1', provider: 'openai', keyLastFour: 'abcd' }]);
    const ok = {
      alias: 'fast',
      ok: true as const,
      status: 200,
      latencyMs: 12,
      connectionId: 'c1',
      model: 'gpt-a',
      fallback: true,
      answer: ' ready \n',
    };
    expect(routeTestText(ok, name)).toBe(
      'fast: openai · gpt-a answered in 12 ms, after an earlier step failed: “ready”.',
    );
    expect(
      routeTestText({ ...ok, connectionId: null, model: null, fallback: false, answer: '' }, name),
    ).toBe('fast: The route answered in 12 ms: an empty answer.');
    expect(
      routeTestText(
        {
          alias: 'fast',
          ok: false,
          status: 429,
          latencyMs: 1,
          error: { code: 'rate_limited', message: 'rate limit exceeded' },
        },
        name,
      ),
    ).toBe('fast failed after 1 ms: rate limit exceeded (rate_limited).');
  });

  it('REQ-426: a stored but retired default says so instead of asking for a first route', () => {
    const [, picked] = setupSteps({
      liveConnections: 1,
      defaultRoute: null,
      testedRoute: null,
      retiredDefault: 'old',
    });
    expect(picked).toMatchObject({
      state: 'next',
      detail: 'The default, old, is retired. Pick a live route under Routes for runs.',
    });
  });

  it('REQ-426: the tested route is remembered for this browser and can be cleared', () => {
    writeTestedRoute('fast');
    expect(readTestedRoute()).toBe('fast');
    writeTestedRoute(null);
    expect(readTestedRoute()).toBeNull();
  });
});

describe('REQ-426: aiProviderMissing', () => {
  const live = { alias: 'fast', retired: false };
  const old = { alias: 'old', retired: true };
  it('REQ-426: no default route, a retired one or an unknown one is missing', () => {
    expect(aiProviderMissing({ route: null, version: 0 }, [live])).toBe(true);
    expect(aiProviderMissing({ route: 'old', version: 2 }, [live, old])).toBe(true);
    expect(aiProviderMissing({ route: 'gone', version: 3 }, [live])).toBe(true);
  });
  it('REQ-426: a live default route is not missing, and an unread input never warns', () => {
    expect(aiProviderMissing({ route: 'fast', version: 1 }, [live, old])).toBe(false);
    expect(aiProviderMissing(undefined, [])).toBe(false);
    expect(aiProviderMissing({ route: null, version: 0 }, undefined)).toBe(false);
  });
});
