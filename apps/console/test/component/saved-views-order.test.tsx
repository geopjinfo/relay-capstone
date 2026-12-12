// @vitest-environment jsdom
import '../support/dom.js';
import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as AnnouncerModule from '../../src/app/announcer.js';
import { AnnouncerProvider, type Announce } from '../../src/app/announcer.js';
import { SavedViews } from '../../src/components/saved-views.js';
import { useSavedViews } from '../../src/hooks/use-saved-views.js';
import { axeViolations } from '../support/axe.js';

// Every key the list announces under, so a test can see the announcer's map stays one entry.
const keys = vi.hoisted(() => new Set<string>());
vi.mock('../../src/app/announcer.js', async (actual) => {
  const real = await actual<typeof AnnouncerModule>();
  return {
    ...real,
    useAnnounce: (): Announce => {
      const announce = real.useAnnounce();
      return (key, text, options) => {
        keys.add(key);
        announce(key, text, options);
      };
    },
  };
});

const KEY = 'relay.views.runs';

function Views(props: { current?: string }) {
  const views = useSavedViews(KEY);
  return (
    <SavedViews
      views={views.views}
      current={props.current ?? ''}
      hrefOf={(q) => `#/runs${q}`}
      onSave={views.save}
      onRemove={views.remove}
      onMove={views.move}
    />
  );
}

const json = (names: string[]): string =>
  JSON.stringify(names.map((name) => ({ name, query: `?q=${name}` })));

function setup(names: string[], current = '') {
  window.localStorage.setItem(KEY, json(names));
  return render(
    <AnnouncerProvider>
      <Views current={current} />
    </AnnouncerProvider>,
  );
}

/** What the browser does in this tab when another tab writes the saved views. */
const otherTabWrites = (key: string | null, names: string[] | null): void => {
  if (names === null) window.localStorage.clear();
  else window.localStorage.setItem(KEY, json(names));
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key }));
  });
};

const order = (): string[] =>
  within(screen.getByRole('list'))
    .getAllByRole('link')
    .map((a) => a.textContent);
const stored = (): string[] => {
  const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
  if (!Array.isArray(raw)) return [];
  const items: readonly unknown[] = raw;
  return items.flatMap((v) =>
    typeof v === 'object' && v !== null && 'name' in v && typeof v.name === 'string'
      ? [v.name]
      : [],
  );
};
const row = (name: string): HTMLElement => {
  const link = screen.getByRole('link', { name });
  const li = link.closest('li');
  if (li === null) throw new Error(`no row ${name}`);
  return li;
};
const live = (): string => document.querySelector('[aria-live="polite"]')?.textContent ?? '';
// jsdom has no DragEvent, so fireEvent drops `relatedTarget`; set it on the event as a browser does.
const dragLeave = (target: Element, relatedTarget: EventTarget | null): void => {
  const event = createEvent.dragLeave(target);
  Object.defineProperty(event, 'relatedTarget', { value: relatedTarget });
  fireEvent(target, event);
};
const transfer = { setData: () => undefined, effectAllowed: '', dropEffect: '' };
/** jsdom runs no CSS animations, and has no AnimationEvent, so React hears the WebKit name. */
const tintEnds = (el: Element): void => {
  const type = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
  act(() => {
    el.dispatchEvent(new Event(type, { bubbles: true }));
  });
};

afterEach(() => {
  window.localStorage.clear();
  keys.clear();
});

describe('saved views order (REQ-358)', () => {
  it('REQ-358: a dragged view lifts, the view under it marks where it lands, and the drop moves and settles it', () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    expect(row('Failures')).toHaveAttribute('data-drag', 'lifted');
    fireEvent.dragOver(row('Webhooks'), { dataTransfer: transfer });
    expect(row('Webhooks')).toHaveAttribute('data-drop', 'after');
    expect(row('Slow')).not.toHaveAttribute('data-drop');
    fireEvent.drop(row('Webhooks'), { dataTransfer: transfer });
    // The lift ends at the drop, even if the browser never sends dragend to the moved row.
    expect(row('Failures')).not.toHaveAttribute('data-drag');
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(order()).toEqual(['Slow', 'Webhooks', 'Failures']);
    expect(stored()).toEqual(['Slow', 'Webhooks', 'Failures']);
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    expect(row('Failures')).not.toHaveAttribute('data-drag');
    expect(live()).toBe('Moved view Failures to position 3 of 3.');
    // Moving up marks the line before the view under the pointer.
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    expect(row('Slow')).toHaveAttribute('data-drop', 'before');
  });

  it('REQ-358: a view dropped outside the list or on itself snaps back and is said not to have moved', () => {
    setup(['Failures', 'Slow']);
    fireEvent.dragStart(row('Slow'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Slow'), { dataTransfer: transfer });
    expect(order()).toEqual(['Failures', 'Slow']);
    expect(row('Slow')).toHaveAttribute('data-landed', 'snap-back');
    expect(live()).toBe('View Slow not moved.');
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Failures'), { dataTransfer: transfer });
    expect(row('Failures')).not.toHaveAttribute('data-drop');
    fireEvent.drop(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(order()).toEqual(['Failures', 'Slow']);
    expect(row('Failures')).toHaveAttribute('data-landed', 'snap-back');
    expect(live()).toBe('View Failures not moved.');
    expect(stored()).toEqual(['Failures', 'Slow']);
    // Over a view, then out of the list: the line goes, and nothing is dropped.
    fireEvent.dragStart(row('Slow'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Failures'), { dataTransfer: transfer });
    expect(row('Failures')).toHaveAttribute('data-drop', 'before');
    dragLeave(screen.getByRole('list'), document.body);
    expect(row('Failures')).not.toHaveAttribute('data-drop');
    fireEvent.dragEnd(row('Slow'), { dataTransfer: transfer });
    expect(order()).toEqual(['Failures', 'Slow']);
  });

  it('REQ-358: Move up and Move down reorder from the keyboard, keep focus and say where the view went', async () => {
    const { container } = setup(['Failures', 'Slow', 'Webhooks']);
    const user = userEvent.setup();
    const up = screen.getByRole('button', { name: 'Move view Failures up' });
    expect(up).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Move view Webhooks down' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(up);
    expect(order()).toEqual(['Failures', 'Slow', 'Webhooks']);
    const down = screen.getByRole('button', { name: 'Move view Failures down' });
    down.focus();
    await user.keyboard('{Enter}');
    expect(order()).toEqual(['Slow', 'Failures', 'Webhooks']);
    expect(screen.getByRole('button', { name: 'Move view Failures down' })).toHaveFocus();
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    expect(live()).toBe('Moved view Failures to position 2 of 3.');
    await user.keyboard('{Enter}');
    expect(order()).toEqual(['Slow', 'Webhooks', 'Failures']);
    expect(screen.getByRole('button', { name: 'Move view Failures down' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Move view Failures down' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(live()).toBe('Moved view Failures to position 3 of 3.');
    expect(stored()).toEqual(['Slow', 'Webhooks', 'Failures']);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-358: a single view has nothing to reorder, so it offers no drag and no move buttons', () => {
    setup(['Failures']);
    expect(row('Failures')).toHaveAttribute('draggable', 'false');
    expect(screen.queryByRole('button', { name: /Move view/ })).toBeNull();
  });

  it('REQ-358: a second Move within the settle tints the view again', async () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move view Failures down' }).focus();
    await user.keyboard('{Enter}');
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    const first = row('Failures').hasAttribute('data-again');
    // The first tint hasn't ended, so data-landed stays; the flipped mark restarts the tint.
    await user.keyboard('{Enter}');
    expect(order()).toEqual(['Slow', 'Webhooks', 'Failures']);
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    expect(row('Failures').hasAttribute('data-again')).toBe(!first);
  });

  it('REQ-358: every move and snap-back is said under one announcer key', async () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move view Failures down' }).focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(live()).toBe('Moved view Failures to position 3 of 3.');
    fireEvent.dragStart(row('Slow'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Slow'), { dataTransfer: transfer });
    expect(live()).toBe('View Slow not moved.');
    expect([...keys]).toEqual(['saved-view-move']);
  });

  it('REQ-358: views another tab saves, moves or clears show here without a reload', () => {
    setup(['Failures', 'Slow']);
    otherTabWrites(KEY, ['Slow', 'Failures', 'Webhooks']);
    expect(order()).toEqual(['Slow', 'Failures', 'Webhooks']);
    // Another key changing leaves the list alone.
    window.localStorage.setItem(KEY, json(['Ignored']));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'relay.views.other' }));
    });
    expect(order()).toEqual(['Slow', 'Failures', 'Webhooks']);
    otherTabWrites(null, null);
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('None yet. Filter the list, then save it here.')).toBeInTheDocument();
  });

  it('REQ-358: a view saved mid-drag leaves the line and the drop on the view it was over', () => {
    setup(['Failures', 'Slow', 'Webhooks'], '?status=failed');
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    expect(row('Slow')).toHaveAttribute('data-drop', 'after');
    // A save puts the new view first, so every row below moves down one place.
    fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'New' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save' }));
    expect(order()).toEqual(['New', 'Failures', 'Slow', 'Webhooks']);
    expect(row('Slow')).toHaveAttribute('data-drop', 'after');
    expect(row('Webhooks')).not.toHaveAttribute('data-drop');
    // Released in the gap, it lands on the view that showed the line.
    fireEvent.drop(screen.getByRole('list'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(order()).toEqual(['New', 'Slow', 'Failures', 'Webhooks']);
    expect(stored()).toEqual(['New', 'Slow', 'Failures', 'Webhooks']);
    expect(live()).toBe('Moved view Failures to position 3 of 4.');
  });

  it('REQ-358: a view another tab removes mid-drag is not moved and snaps back', () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    otherTabWrites(KEY, ['Failures', 'Webhooks']);
    expect(row('Webhooks')).not.toHaveAttribute('data-drop');
    fireEvent.drop(screen.getByRole('list'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(order()).toEqual(['Failures', 'Webhooks']);
    expect(row('Failures')).toHaveAttribute('data-landed', 'snap-back');
    expect(live()).toBe('View Failures not moved.');
  });

  it('REQ-358: each landing on a row flips its mark, even when the lift between two is never drawn', async () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move view Failures down' }).focus();
    await user.keyboard('{Enter}');
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    let mark = row('Failures').hasAttribute('data-again');
    // A lift and a landing can fall in one frame, so the browser never draws the lift between
    // them; only a flipped mark then gives the row a new animation name and restarts the tint.
    const liftAndLand = (land: () => void): void => {
      fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
      land();
      expect(row('Failures').hasAttribute('data-again')).toBe(!mark);
      mark = !mark;
    };
    liftAndLand(() => {
      fireEvent.dragOver(row('Webhooks'), { dataTransfer: transfer });
      fireEvent.drop(row('Webhooks'), { dataTransfer: transfer });
    });
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    liftAndLand(() => {
      fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    });
    expect(row('Failures')).toHaveAttribute('data-landed', 'snap-back');
    liftAndLand(() => {
      fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    });
    expect(row('Failures')).toHaveAttribute('data-landed', 'snap-back');
  });

  it('REQ-358: a view another tab replaces mid-drag stops taking the drop, so the gap refuses it', () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    otherTabWrites(KEY, ['Failures', 'Quick', 'Webhooks']);
    // Not cancelled: the browser shows no drop here instead of a move that does nothing.
    expect(fireEvent.dragOver(screen.getByRole('list'), { dataTransfer: transfer })).toBe(true);
    // The row now under the pointer takes the drop as usual.
    fireEvent.dragOver(row('Quick'), { dataTransfer: transfer });
    expect(row('Quick')).toHaveAttribute('data-drop', 'after');
    fireEvent.drop(screen.getByRole('list'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(order()).toEqual(['Quick', 'Failures', 'Webhooks']);
  });

  it('REQ-358: a dragleave with no relatedTarget (Safari between child elements) keeps the line', () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    dragLeave(row('Slow'), null);
    expect(row('Slow')).toHaveAttribute('data-drop', 'after');
    dragLeave(row('Slow'), row('Webhooks'));
    expect(row('Slow')).toHaveAttribute('data-drop', 'after');
    dragLeave(screen.getByRole('list'), document.body);
    expect(row('Slow')).not.toHaveAttribute('data-drop');
  });

  it('REQ-358: a drop on the list with no drop on a row (Firefox gap release) commits to the nearest row', () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    dragLeave(row('Slow'), null);
    expect(fireEvent.dragOver(screen.getByRole('list'), { dataTransfer: transfer })).toBe(false);
    fireEvent.drop(screen.getByRole('list'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(order()).toEqual(['Slow', 'Failures', 'Webhooks']);
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    expect(row('Failures')).not.toHaveAttribute('data-drag');
    expect(live()).toBe('Moved view Failures to position 2 of 3.');
  });

  it('REQ-358: once the dragged view is gone, neither the gap nor a row takes the drop', () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragOver(row('Slow'), { dataTransfer: transfer });
    otherTabWrites(KEY, ['Slow', 'Webhooks']);
    // Not cancelled: with nothing left to move, the browser shows no drop anywhere in the list.
    expect(fireEvent.dragOver(screen.getByRole('list'), { dataTransfer: transfer })).toBe(true);
    expect(fireEvent.dragOver(row('Webhooks'), { dataTransfer: transfer })).toBe(true);
    expect(row('Webhooks')).not.toHaveAttribute('data-drop');
    expect(fireEvent.drop(screen.getByRole('list'), { dataTransfer: transfer })).toBe(true);
    expect(order()).toEqual(['Slow', 'Webhooks']);
    expect(stored()).toEqual(['Slow', 'Webhooks']);
  });

  it('REQ-358: a landing after a finished tint flips the mark from the landing before it', async () => {
    setup(['Failures', 'Slow', 'Webhooks']);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move view Failures down' }).focus();
    await user.keyboard('{Enter}');
    const first = row('Failures').hasAttribute('data-again');
    // The tint ends, which clears the landing, so the next one must still flip the mark.
    tintEnds(row('Failures'));
    expect(row('Failures')).not.toHaveAttribute('data-landed');
    await user.keyboard('{Enter}');
    expect(row('Failures')).toHaveAttribute('data-landed', 'settle');
    expect(row('Failures').hasAttribute('data-again')).toBe(!first);
    tintEnds(row('Failures'));
    fireEvent.dragStart(row('Failures'), { dataTransfer: transfer });
    fireEvent.dragEnd(row('Failures'), { dataTransfer: transfer });
    expect(row('Failures')).toHaveAttribute('data-landed', 'snap-back');
    expect(row('Failures').hasAttribute('data-again')).toBe(first);
  });
});
