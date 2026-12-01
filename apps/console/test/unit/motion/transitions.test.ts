import { describe, expect, it, vi } from 'vitest';
import { handleSkip } from '../../../src/motion/transitions.js';

describe('view transitions (REQ-351)', () => {
  it('REQ-351: a transition skipped by the next navigation is handled; any other failure still surfaces', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    handleSkip({
      ready: Promise.reject(new DOMException('Transition was skipped', 'AbortError')),
      finished: Promise.resolve(),
    });
    handleSkip({
      ready: Promise.reject(new DOMException('Duplicate name', 'InvalidStateError')),
      finished: Promise.resolve(),
    });
    await new Promise((r) => setTimeout(r, 0));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).toHaveBeenCalledTimes(1);
    expect(String(unhandled.mock.calls[0]?.[0])).toMatch(/Duplicate name/);
  });
});
