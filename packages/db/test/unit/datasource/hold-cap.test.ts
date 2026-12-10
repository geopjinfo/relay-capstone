import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseFailureError } from '@relay/engine';
import { armHoldCap, HoldCapExceededError } from '@relay/db';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('armHoldCap', () => {
  it('REQ-746: stays unexpired and never cancels when disarmed before the cap', async () => {
    const cancel = vi.fn(() => Promise.resolve());
    const cap = armHoldCap(100, cancel);
    vi.advanceTimersByTime(99);
    await cap.disarm();
    vi.advanceTimersByTime(1_000);
    expect(cap.expired).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('REQ-746: expires at the cap, cancels once, and disarm waits for the cancel', async () => {
    let finish: () => void = () => undefined;
    const cancel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const cap = armHoldCap(100, cancel);
    vi.advanceTimersByTime(100);
    expect(cap.expired).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    let disarmed = false;
    const done = cap.disarm().then(() => {
      disarmed = true;
    });
    await Promise.resolve();
    expect(disarmed).toBe(false);
    finish();
    await done;
    expect(disarmed).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('REQ-746: a failed cancel still leaves the transaction expired and disarm resolves', async () => {
    const onCancelError = vi.fn();
    const cap = armHoldCap(10, () => Promise.reject(new Error('pool closed')), onCancelError);
    vi.advanceTimersByTime(10);
    await cap.disarm();
    expect(cap.expired).toBe(true);
    expect(onCancelError).toHaveBeenCalledTimes(1);
  });

  it('REQ-746: HoldCapExceededError is a database failure with its own code', () => {
    const err = new HoldCapExceededError(250);
    expect(err).toBeInstanceOf(DatabaseFailureError);
    expect(err.code).toBe('hold_cap_exceeded');
    expect(err.message).toContain('250');
  });
});
