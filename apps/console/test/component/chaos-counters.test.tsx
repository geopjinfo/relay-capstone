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

describe('chaos worker tiles (REQ-490)', () => {
  it('REQ-490: a tile per worker, the killed worker marked Killed, and the takeover line', () => {
    render(
      <ChaosCounters
        stats={{
          kills: 1,
          executed: 3,
          replayed: 1,
          duplicates: 0,
          workers: [{ id: 'def456abc123', runs: 1 }],
          last_kill: {
            run_id: 'run_0b9f0a52-7a3e-4d8e-9a43-3f1c2b7d5e10',
            worker: 'abc123def456',
            at: '2026-12-10T12:00:00.000Z',
            taken_over_by: 'def456abc123',
          },
        }}
      />,
    );

    const workers = screen.getByRole('list', { name: 'Workers' });
    const tiles = within(workers).getAllByRole('listitem');
    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toHaveTextContent('Worker abc123');
    expect(tiles[0]).toHaveTextContent('Killed');
    expect(tiles[0]).toHaveAttribute('data-tone', 'bad');
    expect(tiles[1]).toHaveTextContent('Worker def456');
    expect(tiles[1]).toHaveTextContent('1 run held');
    expect(tiles[1]).toHaveAttribute('data-tone', 'good');
    expect(tiles[1]).toHaveClass('takeover-mark');
    expect(screen.getByText(/took your run over/)).toHaveTextContent(
      'Worker abc123 → worker def456 took your run over',
    );
  });

  it('REQ-490: a killed worker that restarted and holds runs again still says Killed', () => {
    render(
      <ChaosCounters
        stats={{
          kills: 1,
          executed: 3,
          replayed: 1,
          duplicates: 0,
          workers: [
            { id: 'abc123def456', runs: 1 },
            { id: 'def456abc123', runs: 1 },
          ],
          last_kill: {
            run_id: 'run_0b9f0a52-7a3e-4d8e-9a43-3f1c2b7d5e10',
            worker: 'abc123def456',
            at: '2026-12-10T12:00:00.000Z',
            taken_over_by: 'def456abc123',
          },
        }}
      />,
    );
    const tiles = within(screen.getByRole('list', { name: 'Workers' })).getAllByRole('listitem');
    expect(tiles[0]).toHaveTextContent('Worker abc123Killed, now 1 run held');
    expect(tiles[0]).toHaveAttribute('data-tone', 'bad');
    expect(tiles[1]).toHaveTextContent('1 run held');
    expect(tiles[1]).not.toHaveTextContent('Killed');
  });

  it('REQ-490: older chaos servers with no workers field render nothing new', () => {
    render(<ChaosCounters stats={{ kills: 1, executed: 3, replayed: 1, duplicates: 0 }} />);

    expect(screen.queryByRole('list', { name: 'Workers' })).not.toBeInTheDocument();
    expect(screen.queryByText(/took your run over/)).not.toBeInTheDocument();
  });
});
