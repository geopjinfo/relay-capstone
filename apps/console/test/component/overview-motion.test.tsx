// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { focusManager } from '@tanstack/react-query';
import type { Stats } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Motion from '../../src/motion/animate.js';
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

function poll(): void {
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
      }),
    });
    await screen.findByRole('list', { name: CHART_24H });
    poll();
    await waitFor(() => {
      expect(tile('Runs')).toHaveTextContent('Runs6 runs, open the listupdated');
    });
    expect(tile('AI tokens')).not.toHaveTextContent('updated');
    expect(figure(CHART_24H).className).toContain('chart-enter-grow');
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
});
