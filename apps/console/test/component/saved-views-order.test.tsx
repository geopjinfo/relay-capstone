// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { AnnouncerProvider } from '../../src/app/announcer.js';
import { SavedViews } from '../../src/components/saved-views.js';
import { useSavedViews } from '../../src/hooks/use-saved-views.js';
import { axeViolations } from '../support/axe.js';

const KEY = 'relay.views.runs';

function Views() {
  const views = useSavedViews(KEY);
  return (
    <SavedViews
      views={views.views}
      current=""
      hrefOf={(q) => `#/runs${q}`}
      onSave={views.save}
      onRemove={views.remove}
      onMove={views.move}
    />
  );
}

function setup(names: string[]) {
  window.localStorage.setItem(
    KEY,
    JSON.stringify(names.map((name) => ({ name, query: `?q=${name}` }))),
  );
  return render(
    <AnnouncerProvider>
      <Views />
    </AnnouncerProvider>,
  );
}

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
const transfer = { setData: () => undefined, effectAllowed: '', dropEffect: '' };

afterEach(() => {
  window.localStorage.clear();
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
    fireEvent.dragLeave(screen.getByRole('list'), { relatedTarget: document.body });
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
});
