// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { replayTiming, RunWaterfall } from '../../src/components/run-waterfall.js';
import { stepOf } from '../support/fixtures.js';

const at = (s: number) => new Date(Date.UTC(2026, 11, 10, 12, 0, s)).toISOString();
const steps = [
  stepOf({ step_seq: 1, node_id: 'classify', type: 'ai', started_at: at(0), finished_at: at(4) }),
  stepOf({ step_seq: 2, node_id: 'notify', type: 'http', started_at: at(4), finished_at: at(8) }),
];
const bars = (): Element[] => [...document.querySelectorAll('[data-waterfall-bar]')];

function waterfall(runEnd: string | null) {
  return render(
    <RunWaterfall
      steps={steps}
      runStart={at(0)}
      runEnd={runEnd}
      now={Date.parse(at(8))}
      selected={null}
      stepHref={(seq) => `#/runs/run_1?step=${String(seq)}`}
    />,
  );
}

it('REQ-245: a replay plays the run at 4x, held between 0.6 s and 8 s in all', () => {
  expect(replayTiming({ x: 0, width: 50 }, 8_000)).toEqual({ delay: 0, length: 1_000 });
  expect(replayTiming({ x: 50, width: 50 }, 8_000)).toEqual({ delay: 1_000, length: 1_000 });
  expect(replayTiming({ x: 50, width: 50 }, 1_000)).toEqual({ delay: 300, length: 300 });
  expect(replayTiming({ x: 0, width: 100 }, 3_600_000)).toEqual({ delay: 0, length: 8_000 });
  // A sliver still shows its draw.
  expect(replayTiming({ x: 99, width: 0.5 }, 8_000).length).toBe(80);
});

it('REQ-245: Replay at 4x redraws each finished run bar in order, from where the step started', async () => {
  const user = userEvent.setup();
  waterfall(at(8));
  const before = bars();
  expect(before.every((bar) => !bar.closest('.waterfall-replay'))).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Replay at 4x' }));
  const after = bars();
  expect(after).toHaveLength(2);
  // Fresh bars, so the draw starts again on every press.
  expect(after[0]).not.toBe(before[0]);
  expect(after.every((bar) => bar.closest('.waterfall-replay') !== null)).toBe(true);
  const delays = after.map((bar) =>
    bar instanceof SVGElement ? bar.style.getPropertyValue('--replay-delay') : '',
  );
  expect(delays).toEqual(['0ms', '1000ms']);
  await user.click(screen.getByRole('button', { name: 'Replay at 4x' }));
  expect(bars()[0]).not.toBe(after[0]);
});

it('REQ-245: a run still going has no replay', () => {
  waterfall(null);
  expect(screen.queryByRole('button', { name: 'Replay at 4x' })).toBeNull();
});
