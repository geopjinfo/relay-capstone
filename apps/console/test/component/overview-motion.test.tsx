// @vitest-environment jsdom
import '../support/dom.js';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { focusManager } from '@tanstack/react-query';
import type { Stats } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Motion from '../../src/motion/animate.js';
import { RunsChart } from '../../src/charts/runs-chart.js';
import { json, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const flashes = vi.hoisted((): Element[] => []);
vi.mock('../../src/motion/animate.js', async (importOriginal) => {
  const real: typeof Motion = await importOriginal();
  return {
    ...real,
    animate: (target: Element) => {
      flashes.push(target);
      return real.FINISHED;
    },
  };
});

const NOW = new Date('2026-12-01T12:30:00.000Z');
const enc = encodeURIComponent;
const FROM_24H = '2026-11-30T13:00:00.000Z';
const FROM_7D = '2026-11-25T00:00:00.000Z';
const STATS_24H = `/stats?from=${enc(FROM_24H)}&bucket=hour`;
const STATS_7D = `/stats?from=${enc(FROM_7D)}&bucket=day`;
const zero = { queued: 0, running: 0, waiting_approval: 0, succeeded: 0, failed: 0, cancelled: 0 };

function stats(total: number, over: Partial<Stats> = {}): Stats {
  return {
    from: FROM_24H,
    to: NOW.toISOString(),
    bucket: 'hour',
    runs: {
      total,
      by_status: { ...zero, succeeded: total },
      by_trigger: { manual: total, webhook: 0 },
    },
    success_rate: 1,
    duration_ms: { p50: 1500, p95: 42_000 },
    ai_tokens_used: 10,
    approvals_pending: 0,
    series: [{ start: '2026-12-01T12:00:00.000Z', by_status: { ...zero, succeeded: total } }],
    ...over,
  };
}

const empty = { runs: [], next_cursor: null };
function routes(over: Record<string, Responder>): Record<string, Responder> {
  return {
    'GET /runs': () => json(200, empty),
    [`GET /runs?status=failed%2Ccancelled&createdFrom=${enc(FROM_24H)}`]: () => json(200, empty),
    [`GET /runs?status=failed%2Ccancelled&createdFrom=${enc(FROM_7D)}`]: () => json(200, empty),
    'GET /approvals?status=pending&limit=50': () => json(200, { approvals: [], next_cursor: null }),
    ...over,
  };
}

const tile = (label: string): HTMLElement => {
  const box = screen.getByText(label, { selector: 'dt' }).parentElement;
  if (box === null) throw new Error(`no tile ${label}`);
  return box;
};
const figure = (name: string): HTMLElement => {
  const found = screen.getByRole('list', { name }).closest('figure');
  if (found === null) throw new Error('no chart');
  return found;
};
const CHART_24H = 'Runs created in the last 24 hours, per hour';

/** jsdom runs no CSS animations, so the end a browser would fire is sent by hand. */
function animationEnd(target: Element | null, animationName: string): void {
  if (target === null) throw new Error('nothing animated');
  // jsdom has no AnimationEvent, so React listens for the WebKit-prefixed name instead.
  const type = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
  target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { animationName }));
}

function poll(): void {
  // Each read gets its own fetch time, as it would with a running clock.
  vi.setSystemTime(Date.now() + 1000);
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  flashes.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  window.localStorage.removeItem('relay.appearance.motion');
  document.documentElement.removeAttribute('data-motion');
});

describe('overview motion (REQ-357)', () => {
  it('REQ-357: a polled change flashes the tile once in place; the first values never flash', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    let n = 0;
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => {
          n += 1;
          return json(200, stats(n === 1 ? 5 : 6));
        },
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    expect(tile('Runs')).toHaveTextContent('5');
    expect(flashes).toEqual([]);
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('6');
    });
    // Only the tile whose value changed, and its number is simply the new one.
    expect(flashes).toEqual([tile('Runs')]);
    expect(tile('Runs')).not.toHaveTextContent('updated');
  });

  it('REQ-357: under reduced motion a changed tile shows a static updated mark instead', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    let n = 0;
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => {
          n += 1;
          return json(200, stats(n === 1 ? 5 : 6));
        },
        [`GET ${STATS_7D}`]: () => json(200, stats(40, { from: FROM_7D, bucket: 'day' })),
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('Runs6 runs, open the listupdated');
    });
    expect(tile('AI tokens')).not.toHaveTextContent('updated');
    // A new range starts its tiles afresh, so the mark doesn't carry over.
    await userEvent.setup().click(screen.getByRole('link', { name: '7 days' }));
    await screen.findByRole('list', { name: 'Runs created in the last 7 days, per day' });
    expect(tile('Runs')).toHaveTextContent('40');
    expect(tile('Runs')).not.toHaveTextContent('updated');
  });

  it('REQ-357: the chart grows on first reveal, a poll keeps it in place, and a new range fades in without flashing tiles', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    let n = 0;
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => {
          n += 1;
          return json(200, stats(n === 1 ? 5 : 7));
        },
        [`GET ${STATS_7D}`]: () =>
          json(
            200,
            stats(40, {
              from: FROM_7D,
              bucket: 'day',
              series: [{ start: '2026-11-27T00:00:00.000Z', by_status: { ...zero, failed: 5 } }],
            }),
          ),
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    const first = figure(CHART_24H);
    expect(first.className).toContain('chart-enter-grow');
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('7');
    });
    expect(figure(CHART_24H)).toBe(first);
    flashes.length = 0;
    await userEvent.setup().click(screen.getByRole('link', { name: '7 days' }));
    await screen.findByRole('list', { name: 'Runs created in the last 7 days, per day' });
    const next = figure('Runs created in the last 7 days, per day');
    expect(next.className).toContain('chart-enter-fade');
    expect(next.className).not.toContain('chart-enter-grow');
    expect(tile('Runs')).toHaveTextContent('40');
    expect(flashes).toEqual([]);
  });

  it('REQ-357: a value back after a failed read, or on a range shown again from the cache, does not flash', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    let n = 0;
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => {
          n += 1;
          if (n === 2) return json(500, { error: { code: 'internal', message: 'down' } });
          return json(200, stats(n));
        },
        [`GET ${STATS_7D}`]: () => json(200, stats(40, { from: FROM_7D, bucket: 'day' })),
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    poll();
    await screen.findByText(/couldn’t load/);
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('3');
    });
    expect(flashes).toEqual([]);
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: '7 days' }));
    await screen.findByRole('list', { name: 'Runs created in the last 7 days, per day' });
    // Back to 24 hours: the cached 3 shows, the refetch brings 4, and neither is a poll's news.
    vi.setSystemTime(Date.now() + 1000);
    await user.click(screen.getByRole('link', { name: '24 hours' }));
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('4');
    });
    expect(flashes).toEqual([]);
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('5');
    });
    expect(flashes).toEqual([tile('Runs')]);
  });

  it('REQ-357: cached stats a first poll refreshes do not flash; a later poll with a new value flashes once (D-2983)', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    let n7 = 0;
    const seven = [40, 41, 42];
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => json(200, stats(5)),
        [`GET ${STATS_7D}`]: () => {
          n7 += 1;
          return json(200, stats(seven[n7 - 1] ?? 42, { from: FROM_7D, bucket: 'day' }));
        },
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: '7 days' }));
    await screen.findByRole('list', { name: 'Runs created in the last 7 days, per day' });
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('40');
    });
    await user.click(screen.getByRole('link', { name: '24 hours' }));
    await screen.findByRole('list', { name: CHART_24H });
    // Back on 7 days: the cached 40 shows and the first refetch brings 41, which nobody watched change.
    vi.setSystemTime(Date.now() + 1000);
    await user.click(screen.getByRole('link', { name: '7 days' }));
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('41');
    });
    expect(flashes).toEqual([]);
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('42');
    });
    expect(flashes).toEqual([tile('Runs')]);
  });

  it('REQ-357: a bar a poll adds after the first reveal just appears', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    let n = 0;
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => {
          n += 1;
          const series = [
            { start: '2026-12-01T11:00:00.000Z', by_status: { ...zero, succeeded: 2 } },
            ...(n === 1
              ? []
              : [{ start: '2026-12-01T12:00:00.000Z', by_status: { ...zero, succeeded: 3 } }]),
          ];
          return json(200, stats(n === 1 ? 2 : 5, { series }));
        },
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    const chart = figure(CHART_24H);
    expect(chart.className).toContain('chart-enter-grow');
    expect(chart.querySelectorAll('svg g')).toHaveLength(1);
    act(() => {
      animationEnd(chart.querySelector('svg g'), 'chart-grow');
    });
    expect(chart.className).not.toContain('chart-enter-grow');
    poll();
    await waitFor(() => {
      expect(chart.querySelectorAll('svg g')).toHaveLength(2);
    });
    expect(figure(CHART_24H)).toBe(chart);
    expect(chart.className).not.toMatch(/chart-enter/);
  });

  it('REQ-357: the grow class stays until the bars finish growing, however long that takes, and only their own end clears it', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    renderSignedIn({
      hash: '#/',
      routes: routes({ [`GET ${STATS_24H}`]: () => json(200, stats(5)) }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    const chart = figure(CHART_24H);
    // Well past --dur-watch: a late frame must not cut the last step, so no timer ends it.
    await act(() => new Promise((done) => setTimeout(done, 400)));
    expect(chart.className).toContain('chart-enter-grow');
    act(() => {
      animationEnd(chart, 'tile-fade');
    });
    expect(chart.className).toContain('chart-enter-grow');
    act(() => {
      animationEnd(chart.querySelector('svg g'), 'chart-grow');
    });
    expect(chart.className).not.toMatch(/chart-enter/);
  });

  it('REQ-357: with motion cut, or no bar to grow, the chart starts without an entrance class', async () => {
    for (const [motion, total] of [
      ['reduced', 5],
      ['full', 0],
    ] as const) {
      window.localStorage.setItem('relay.appearance.motion', motion);
      const view = renderSignedIn({
        hash: '#/',
        routes: routes({ [`GET ${STATS_24H}`]: () => json(200, stats(total)) }),
      });
      await screen.findByRole('list', { name: CHART_24H });
      expect(figure(CHART_24H).className, motion).not.toMatch(/chart-enter/);
      view.unmount();
    }
  });

  it('REQ-357: the numbers and the words for each column are the same with motion cut', async () => {
    const read = async (motion: string): Promise<string[]> => {
      window.localStorage.setItem('relay.appearance.motion', motion);
      const view = renderSignedIn({
        hash: '#/',
        routes: routes({ [`GET ${STATS_24H}`]: () => json(200, stats(5)) }),
      });
      const list = await screen.findByRole('list', { name: CHART_24H });
      // Wait for every tile's number, not just the chart, before comparing.
      await waitFor(() => {
        expect(tile('Approvals waiting')).toHaveTextContent(/\d/);
        // The first numbers count up once with motion on; compare them once they settle.
        expect(document.querySelector('[data-counting]')).toBeNull();
      });
      const words = [
        ...[...list.querySelectorAll('li')].map((li) => li.textContent),
        ...[
          'Runs',
          'Success rate',
          'Failed',
          'Duration, p50 / p95',
          'Approvals waiting',
          'AI tokens',
        ].map((t) => tile(t).textContent),
      ];
      view.unmount();
      return words;
    };
    expect(await read('reduced')).toEqual(await read('full'));
  });
});

describe('overview count-up (REQ-357, ADR-0013)', () => {
  const frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    frames.length = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const runFrame = (at: number): void => {
    const pending = frames.splice(0);
    act(() => {
      for (const cb of pending) cb(at);
    });
  };
  const counting = (label: string): Element | null => tile(label).querySelector('[data-counting]');

  it('REQ-357: the first numbers of a visit count up once, read whole by assistive tech, and a poll just replaces them', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    let n = 0;
    renderSignedIn({
      hash: '#/',
      routes: routes({
        [`GET ${STATS_24H}`]: () => {
          n += 1;
          return json(200, stats(n === 1 ? 500 : 600));
        },
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    // Counting starts at zero; the full value is there for a screen reader all along.
    expect(counting('Runs')).toHaveTextContent('0');
    expect(counting('Runs')).toHaveAttribute('aria-hidden', 'true');
    expect(tile('Runs').querySelector('.visually-hidden')).toHaveTextContent('500');
    runFrame(0);
    runFrame(210);
    const midway = Number(counting('Runs')?.textContent);
    expect(midway).toBeGreaterThan(250);
    expect(midway).toBeLessThan(500);
    runFrame(420);
    expect(counting('Runs')).toBeNull();
    expect(tile('Runs')).toHaveTextContent(/^Runs500 runs, open the list$/);
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('600');
    });
    expect(counting('Runs')).toBeNull();
  });

  it('REQ-348: with Motion set to Reduced the numbers show at once', async () => {
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    renderSignedIn({
      hash: '#/',
      routes: routes({ [`GET ${STATS_24H}`]: () => json(200, stats(500)) }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    expect(counting('Runs')).toBeNull();
    expect(tile('Runs')).toHaveTextContent(/^Runs500 runs, open the list$/);
  });
});

describe('the chart entrance ends however its animation stops (REQ-357, #1345)', () => {
  const bars = [{ start: NOW.getTime(), by_status: { ...zero, succeeded: 2 }, total: 2 }];
  const chart = (entrance: 'grow' | 'fade') => (
    <RunsChart columns={bars} bucket="hour" label={CHART_24H} entrance={entrance} />
  );
  const shown = (): HTMLElement => figure(CHART_24H);

  it('REQ-357: a grow cut short, as a Motion change to Reduced does, drops the class so it never replays', () => {
    document.documentElement.dataset.motion = 'full';
    render(chart('grow'));
    expect(shown().className).toContain('chart-enter-grow');
    // animation: none cancels the grow: the browser fires animationcancel, never animationend.
    act(() => {
      const bar = shown().querySelector('svg g');
      if (bar === null) throw new Error('no bar');
      const cancel = new Event('animationcancel', { bubbles: true });
      bar.dispatchEvent(Object.assign(cancel, { animationName: 'chart-grow' }));
    });
    expect(shown().className).not.toMatch(/chart-enter/);
  });

  it("REQ-357: a changed entrance plays and ends on its own rather than keeping the last one's end", () => {
    document.documentElement.dataset.motion = 'full';
    const view = render(chart('grow'));
    act(() => {
      animationEnd(shown().querySelector('svg g'), 'chart-grow');
    });
    expect(shown().className).not.toMatch(/chart-enter/);
    view.rerender(chart('fade'));
    expect(shown().className).toContain('chart-enter-fade');
    act(() => {
      animationEnd(shown(), 'chart-fade');
    });
    expect(shown().className).not.toMatch(/chart-enter/);
  });

  it('REQ-357: a changed entrance under reduced motion never puts a class on', () => {
    document.documentElement.dataset.motion = 'reduced';
    const view = render(chart('grow'));
    view.rerender(chart('fade'));
    expect(shown().className).not.toMatch(/chart-enter/);
  });
});
