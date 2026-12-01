// @vitest-environment jsdom
import '../support/dom.js';
import { render } from '@testing-library/react';
import { useEffect, type JSX } from 'react';
import { describe, expect, it, vi } from 'vitest';

const run = vi.fn(() => Promise.resolve());
vi.mock('motion/react-mini', () => ({
  useAnimate: () => [{ current: null, animations: [] }, run],
}));

const { useMotion } = await import('../../src/motion/use-motion.js');

function Toast(props: { onDone: () => void }): JSX.Element {
  const [scope, play] = useMotion<HTMLDivElement>();
  useEffect(() => {
    void play(scope.current, { opacity: [0, 1] }, { speed: 'base' }).finished.then(props.onDone);
  }, [play, scope, props.onDone]);
  return <div ref={scope}>Saved</div>;
}

describe('useMotion (REQ-350)', () => {
  window.matchMedia = vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  it('REQ-350: tier 2 runs useAnimate from motion/react-mini with token timing', async () => {
    const done = vi.fn();
    render(<Toast onDone={done} />);
    await vi.waitFor(() => {
      expect(done).toHaveBeenCalled();
    });
    expect(run).toHaveBeenCalledWith(
      expect.anything(),
      { opacity: [0, 1] },
      {
        duration: 0.16,
        ease: [0.4, 0, 0.2, 1],
      },
    );
  });
});
