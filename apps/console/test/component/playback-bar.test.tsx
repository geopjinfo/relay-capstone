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

  it('REQ-354: a parent re-render mid-wait does not restart the play interval', () => {
    vi.useFakeTimers();
    const { rerender } = render(<Player total={4} />);
    act(() => {
      button('Play').click();
    });
    act(() => {
      vi.advanceTimersByTime(PLAY_INTERVAL_MS - 200);
    });
    // A poll re-renders the parent with new props; the wait already under way keeps going.
    rerender(<Player total={4} noun="event" />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(field()).toHaveValue(2);
  });

  it("REQ-354: the field rules are the bar's own, and typing out of range stops play", async () => {
    const user = userEvent.setup();
    render(<Player total={5} />);
    await user.clear(field());
    expect(field()).toHaveValue(null);
    await user.keyboard('3');
    expect(field()).toHaveValue(3);
    await user.click(button('Play'));
    expect(button('Pause')).toBeInTheDocument();
    // Type over the selected value, so play never sees an empty field first.
    await user.tripleClick(field());
    await user.keyboard('9');
    // Out of range: play stops and the draft waits.
    expect(button('Play')).toBeInTheDocument();
    expect(field()).toHaveValue(9);
    await user.keyboard('{Enter}');
    expect(field()).toHaveValue(5);
  });

  it('REQ-354: with nothing to play the bar is unavailable and the field stays in range', () => {
    render(<Player total={0} unavailable />);
    expect(field()).toHaveAttribute('max', '1');
    expect(button('Play')).toHaveAttribute('aria-disabled', 'true');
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

  it('REQ-354: a draft typed before the bar turns unavailable is not committed', async () => {
    const user = userEvent.setup();
    const onGo = vi.fn();
    const props: PlaybackBarProps = {
      noun: 'event',
      at: 2,
      total: 5,
      playing: false,
      onGo,
      onPlay: vi.fn(),
      onPause: vi.fn(),
      onHold: vi.fn(),
    };
    const { rerender } = render(<PlaybackBar {...props} />);
    await user.tripleClick(field());
    await user.keyboard('9');
    expect(onGo).not.toHaveBeenCalled();
    // An edit makes the simulation stale while 9 waits in the field: Enter must not move.
    rerender(<PlaybackBar {...props} unavailable />);
    await user.keyboard('{Enter}');
    expect(onGo).not.toHaveBeenCalled();
    expect(field()).toHaveValue(2);
  });

  it('REQ-354: Live is pressed while on, and an unavailable bar ignores it', async () => {
    const user = userEvent.setup();
    const onLive = vi.fn();
    const props: PlaybackBarProps = {
      noun: 'step',
      at: 3,
      total: 3,
      playing: false,
      live: { on: true, onLive },
      onGo: vi.fn(),
      onPlay: vi.fn(),
      onPause: vi.fn(),
      onHold: vi.fn(),
    };
    const { rerender } = render(<PlaybackBar {...props} />);
    expect(button('Live')).toHaveAttribute('aria-pressed', 'true');
    expect(button('Live')).not.toHaveAttribute('aria-disabled');
    await user.click(button('Live'));
    expect(onLive).toHaveBeenCalledTimes(1);
    rerender(<PlaybackBar {...props} live={{ on: false, onLive }} unavailable />);
    expect(button('Live')).toHaveAttribute('aria-pressed', 'false');
    expect(button('Live')).toHaveAttribute('aria-disabled', 'true');
    expect(button('Live')).not.toBeDisabled();
    await user.click(button('Live'));
    expect(onLive).toHaveBeenCalledTimes(1);
  });
});
