// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChaosCounters } from '../../src/routes/try/chaos-panel.js';

describe('ChaosCounters', () => {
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

  it('REQ-490: older chaos servers with no workers field render nothing new', () => {
    render(<ChaosCounters stats={{ kills: 1, executed: 3, replayed: 1, duplicates: 0 }} />);

    expect(screen.queryByRole('list', { name: 'Workers' })).not.toBeInTheDocument();
    expect(screen.queryByText(/took your run over/)).not.toBeInTheDocument();
  });
});
