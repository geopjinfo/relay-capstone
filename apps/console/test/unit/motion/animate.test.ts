// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const miniAnimate = vi.fn(() => Promise.resolve());
vi.mock('motion/mini', () => ({ animate: miniAnimate }));

const { animate, timing } = await import('../../../src/motion/animate.js');
const { prefersReducedMotion } = await import('../../../src/motion/reduced.js');

function systemPrefersReduced(reduce: boolean): void {
  window.matchMedia = vi.fn((query: string) => ({
    matches: reduce && query === '(prefers-reduced-motion: reduce)',
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe('motion primitives (REQ-350)', () => {
  beforeEach(() => {
    miniAnimate.mockClear();
    systemPrefersReduced(false);
    delete document.documentElement.dataset.motion;
  });
  afterEach(() => {
    delete document.documentElement.dataset.motion;
  });

  it('REQ-350: timing comes from the tokens, in seconds, with the brand easing', () => {
    expect(timing('instant')).toEqual({ duration: 0.08, ease: [0.4, 0, 0.2, 1] });
    expect(timing('base')).toEqual({ duration: 0.16, ease: [0.4, 0, 0.2, 1] });
    expect(timing('base', { exit: true }).duration).toBe(0.12);
    expect(timing('watch').duration).toBe(0.24);
  });

  it('REQ-350: animate runs motion/mini with token timing', async () => {
    const el = document.createElement('div');
    const handle = animate(el, { opacity: [0, 1] }, { speed: 'fast' });
    await handle.finished;
    expect(miniAnimate).toHaveBeenCalledWith(
      el,
      { opacity: [0, 1] },
      {
        duration: 0.12,
        ease: [0.4, 0, 0.2, 1],
      },
    );
  });

  it('REQ-350: a repeating animation is capped at three cycles', () => {
    const el = document.createElement('div');
    animate(el, { opacity: [1, 0.4, 1] }, { speed: 'watch', repeat: 10 });
    expect(miniAnimate).toHaveBeenCalledWith(
      el,
      { opacity: [1, 0.4, 1] },
      {
        duration: 0.24,
        ease: [0.4, 0, 0.2, 1],
        repeat: 2,
      },
    );
  });

  it('REQ-350: under the system reduced-motion setting nothing runs and it is already finished', async () => {
    systemPrefersReduced(true);
    const handle = animate(document.createElement('div'), { opacity: [0, 1] }, { speed: 'base' });
    await expect(handle.finished).resolves.toBeUndefined();
    expect(miniAnimate).not.toHaveBeenCalled();
    handle.stop();
  });

  it('REQ-350: the in-app setting wins over the system either way', () => {
    systemPrefersReduced(true);
    document.documentElement.dataset.motion = 'full';
    expect(prefersReducedMotion()).toBe(false);
    systemPrefersReduced(false);
    document.documentElement.dataset.motion = 'reduced';
    expect(prefersReducedMotion()).toBe(true);
    document.documentElement.dataset.motion = 'system';
    expect(prefersReducedMotion()).toBe(false);
  });
});
