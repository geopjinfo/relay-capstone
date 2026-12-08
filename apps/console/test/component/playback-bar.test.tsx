// @vitest-environment jsdom
import '../support/dom.js';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type JSX } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLAY_INTERVAL_MS,
  PlaybackBar,
  usePlayTimer,
  type PlaybackBarProps,
} from '../../src/components/playback-bar.js';
import { axeViolations } from '../support/axe.js';

afterEach(() => {
  vi.useRealTimers();
});

/** The bar driven the way the simulator drives it: position and play state held above it. */
function Player(props: {
  total: number;
  unavailable?: boolean;
  noun?: PlaybackBarProps['noun'];
}): JSX.Element {
  const [at, setAt] = useState(props.total);
  const [playing, setPlaying] = useState(false);
  const moving = playing && at < props.total;
  usePlayTimer(moving, at, () => {
    setAt((n) => Math.min(n + 1, props.total));
  });
  return (
    <PlaybackBar
      noun={props.noun ?? 'event'}
      at={at}
      total={props.total}
      playing={moving}
      {...(props.unavailable === undefined ? {} : { unavailable: props.unavailable })}
      onGo={(n) => {
        setPlaying(false);
        setAt(n);
      }}
      onPlay={() => {
        if (at >= props.total) setAt(1);
        setPlaying(true);
      }}
      onPause={() => {
        setPlaying(false);
      }}
      onHold={() => {
        setPlaying(false);
      }}
    >
      <span>{`Showing ${String(at)} of ${String(props.total)}`}</span>
    </PlaybackBar>
  );
}

const bar = () => screen.getByRole('toolbar', { name: 'Playback' });
const button = (name: string) => within(bar()).getByRole('button', { name });
const field = () => within(bar()).getByRole('spinbutton');

describe('shared playback bar (REQ-354 part three)', () => {
  it('REQ-354: names its controls by what it plays, with First, Previous, Next and Last', async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<Player total={5} />);
    for (const name of ['First event', 'Previous event', 'Play', 'Next event', 'Last event'])
      expect(button(name)).toBeInTheDocument();
    expect(within(bar()).getByRole('spinbutton', { name: /Event/ })).toHaveValue(5);
    await user.click(button('First event'));
    expect(field()).toHaveValue(1);
    await user.click(button('Last event'));
    expect(field()).toHaveValue(5);
    expect(button('Last event')).toHaveAttribute('aria-disabled', 'true');
    expect(await axeViolations(container)).toEqual([]);
    rerender(<Player total={5} noun="step" />);
    expect(button('Previous step')).toBeInTheDocument();
  });

  it('REQ-354: plays one position per interval from the start and stops at the end', () => {
    vi.useFakeTimers();
    render(<Player total={3} />);
    act(() => {
      button('Play').click();
    });
    expect(field()).toHaveValue(1);
    for (const want of [2, 3]) {
      act(() => {
        vi.advanceTimersByTime(PLAY_INTERVAL_MS);
      });
      expect(field()).toHaveValue(want);
    }
    expect(button('Play')).toBeInTheDocument();
  });

  it('REQ-354: unavailable leaves every control focusable but inert', async () => {
    const user = userEvent.setup();
    render(<Player total={4} unavailable />);
    for (const name of ['First event', 'Previous event', 'Play', 'Next event', 'Last event']) {
      expect(button(name)).toHaveAttribute('aria-disabled', 'true');
      expect(button(name)).not.toBeDisabled();
    }
    await user.click(button('First event'));
    await user.click(button('Play'));
    expect(field()).toHaveValue(4);
    expect(field()).toHaveAttribute('readonly');
    expect(screen.getByText('Showing 4 of 4')).toBeInTheDocument();
  });
});
