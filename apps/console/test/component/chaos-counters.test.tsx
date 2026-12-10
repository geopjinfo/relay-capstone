// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChaosCounters } from '../../src/routes/try/chaos-panel.js';

const { animate } = vi.hoisted(() => {
  const controls = () => ({
    stop: vi.fn(),
    then: (done: () => void) => {
      done();
    },
  });
  return { animate: vi.fn<(el: Element) => ReturnType<typeof controls>>(controls) };
});
vi.mock('motion/mini', () => ({ animate }));

beforeEach(() => {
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
});

const STATS = { kills: 2, executed: 3, replayed: 2, duplicates: 0 };

describe('chaos counters as tiles (REQ-490)', () => {
  it('REQ-490: each counter is a term and value tile, and zero duplicates reads as good', () => {
    render(<ChaosCounters stats={STATS} />);
    const region = screen.getByRole('region', { name: 'Crash test' });
    const tile = within(region).getByText('Side effects carried out twice').closest('[data-tone]');
    expect(tile).toHaveAttribute('data-tone', 'good');
    expect(tile).toHaveTextContent('0');
    expect(within(region).getByText('Workers killed').tagName).toBe('DT');
  });

  it('REQ-490: a duplicate turns its tile to the danger tone', () => {
    render(<ChaosCounters stats={{ ...STATS, duplicates: 1 }} />);
    const tile = screen.getByText('Side effects carried out twice').closest('[data-tone]');
    expect(tile).toHaveAttribute('data-tone', 'bad');
  });

  it('REQ-490: a counter that moves flashes once; the others stay still', () => {
    const { rerender } = render(<ChaosCounters stats={STATS} />);
    animate.mockClear();
    rerender(<ChaosCounters stats={{ ...STATS, kills: 3 }} />);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0]?.[0]).toHaveTextContent('Workers killed');
  });
});
