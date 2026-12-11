import { describe, expect, it, vi } from 'vitest';
import { runListChange } from '../../../src/app/run-list-change.js';
import { connectionOf, updatedText } from '../../../src/components/live-indicator.js';
import {
  focusRefetch,
  IDLE_POLL_MS,
  LIST_POLL_MS,
  MAX_BACKOFF_MS,
  pollInterval,
  RUN_POLL_MS,
  runPollInterval,
} from '../../../src/hooks/polling.js';
import { runOf, summaryOf } from '../../support/fixtures.js';

const ok = { status: 'success' } as const;
const failed = { status: 'error' } as const;
const live = { paused: false };

describe('adaptive polling', () => {
  it('REQ-253a: a token tab polls at the v1 base and never asks whether the list is idle', () => {
    const idle = vi.fn(() => true);
    expect(pollInterval(RUN_POLL_MS, null, ok)).toBe(RUN_POLL_MS);
    expect(pollInterval(LIST_POLL_MS, null, failed, idle)).toBe(LIST_POLL_MS);
    expect(idle).not.toHaveBeenCalled();
    expect(focusRefetch(null)).toBe(true);
  });

  it('REQ-253a: a paused tab stops polling and focus refetches', () => {
    expect(pollInterval(RUN_POLL_MS, { paused: true }, ok)).toBe(false);
    expect(focusRefetch({ paused: true })).toBe(false);
    expect(focusRefetch(live)).toBe(true);
  });

  it('REQ-253a: a failing poll backs off to four times the base, at most 30 s', () => {
    expect(pollInterval(RUN_POLL_MS, live, failed)).toBe(4 * RUN_POLL_MS);
    expect(pollInterval(LIST_POLL_MS, live, failed)).toBe(4 * LIST_POLL_MS);
    expect(pollInterval(30_000, live, failed)).toBe(MAX_BACKOFF_MS);
    expect(pollInterval(60_000, live, failed)).toBe(60_000);
  });

  it('REQ-253a: an idle list slows to 10 s, never faster than its base', () => {
    expect(pollInterval(LIST_POLL_MS, live, ok, () => true)).toBe(IDLE_POLL_MS);
    expect(pollInterval(LIST_POLL_MS, live, ok, () => false)).toBe(LIST_POLL_MS);
    expect(pollInterval(30_000, live, ok, () => true)).toBe(30_000);
  });

  it('REQ-253b: quick reconnects cannot postpone the next safety read', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const safetyLive = {
      paused: false,
      feed: 'streaming' as const,
      safetyPollStartedAt: 0,
      setPaused: vi.fn(),
    };
    expect(runPollInterval(RUN_POLL_MS, safetyLive, ok)).toBe(60_000);
    vi.setSystemTime(30_000);
    expect(runPollInterval(RUN_POLL_MS, { ...safetyLive }, ok)).toBe(30_000);
    vi.setSystemTime(59_999);
    expect(runPollInterval(RUN_POLL_MS, { ...safetyLive }, ok)).toBe(1);
  });
});

describe('live indicator text', () => {
  it('REQ-253a: says how fresh the data is, coarsely', () => {
    const t = 1_000_000;
    expect(updatedText(0, t)).toBe('Loading');
    expect(updatedText(t, t + 4_999)).toBe('Updated just now');
    expect(updatedText(t, t + 12_000)).toBe('Updated 12 s ago');
    expect(updatedText(t, t + 185_000)).toBe('Updated 3 min ago');
    // A clock a little behind the data reads as fresh, not as the future.
    expect(updatedText(t, t - 2_000)).toBe('Updated just now');
  });

  it('REQ-253a: paused wins over offline, offline over a failing poll', () => {
    expect(connectionOf(true, false, true)).toBe('paused');
    expect(connectionOf(false, false, true)).toBe('offline');
    expect(connectionOf(false, true, true)).toBe('failing');
    expect(connectionOf(false, true, false)).toBe('live');
  });
});

describe('runs list announcements', () => {
  const a = summaryOf(runOf('wf_expense_approval', { run_id: 'run_a', status: 'running' }));
  const b = summaryOf(runOf('wf_expense_approval', { run_id: 'run_b', status: 'queued' }));

  it('REQ-253a: counts new runs and runs whose status changed', () => {
    expect(runListChange([a, b], [a, b])).toBeNull();
    expect(runListChange([b, a], [a])).toBe('1 new run.');
    expect(
      runListChange(
        [
          { ...a, status: 'succeeded' },
          { ...b, status: 'running' },
        ],
        [a, b],
      ),
    ).toBe('2 runs changed status.');
    const c = summaryOf(runOf('wf_runaway', { run_id: 'run_c' }));
    const d = summaryOf(runOf('wf_runaway', { run_id: 'run_d' }));
    expect(runListChange([c, d, { ...a, status: 'failed' }], [a, b])).toBe(
      '2 new runs. 1 run changed status.',
    );
  });

  it('REQ-253a: a run that dropped off the first page is not news', () => {
    expect(runListChange([a], [a, b])).toBeNull();
  });
});
