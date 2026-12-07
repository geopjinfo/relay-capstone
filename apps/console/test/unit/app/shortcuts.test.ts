// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { goTarget, nextRow, rowTargets, shortcutFor } from '../../../src/app/shortcuts.js';
import { commandsFor, filterCommands } from '../../../src/components/command-palette.js';

const press = (key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, 'target', { value: target });
  return event;
};

const NAV = [
  { label: 'Workflows', href: '#/workflows' },
  { label: 'Runs', href: '#/runs' },
  { label: 'Settings', href: '#/settings/admin' },
];

describe('keyboard shortcuts (REQ-254)', () => {
  it('REQ-254: Ctrl+K and Cmd+K open the palette even from a text field', () => {
    const input = document.createElement('input');
    expect(shortcutFor(press('k', { ctrlKey: true }, input))).toEqual({ kind: 'palette' });
    expect(shortcutFor(press('K', { metaKey: true }))).toEqual({ kind: 'palette' });
    expect(shortcutFor(press('k', { ctrlKey: true, altKey: true }))).toBeNull();
  });

  it('REQ-254: single keys need no modifier and no text field; ? allows Shift', () => {
    expect(shortcutFor(press('g'))).toEqual({ kind: 'go' });
    expect(shortcutFor(press('j'))).toEqual({ kind: 'row', step: 1 });
    expect(shortcutFor(press('k'))).toEqual({ kind: 'row', step: -1 });
    expect(shortcutFor(press('?', { shiftKey: true }))).toEqual({ kind: 'help' });
    expect(shortcutFor(press('J', { shiftKey: true }))).toBeNull();
    expect(shortcutFor(press('g', { altKey: true }))).toBeNull();
    expect(shortcutFor(press('j', { repeat: true }))).toBeNull();
    const area = document.createElement('textarea');
    expect(shortcutFor(press('g', {}, area))).toBeNull();
    const checkbox = Object.assign(document.createElement('input'), { type: 'checkbox' });
    expect(shortcutFor(press('j', {}, checkbox))).toEqual({ kind: 'row', step: 1 });
  });

  it('REQ-254: the key after G passes the same guards as any single key', () => {
    const input = document.createElement('input');
    expect(shortcutFor(press('r'), true)).toEqual({ kind: 'go_to', key: 'r' });
    expect(shortcutFor(press('r', {}, input), true)).toBeNull();
    expect(shortcutFor(press('r', { isComposing: true }), true)).toBeNull();
    expect(shortcutFor(press('R', { shiftKey: true }), true)).toBeNull();
    expect(shortcutFor(press('r', { repeat: true }), true)).toBeNull();
  });

  it('REQ-254: G X only reaches pages the nav has', () => {
    expect(goTarget(NAV, 'r')?.href).toBe('#/runs');
    expect(goTarget(NAV, 'R')?.href).toBe('#/runs');
    expect(goTarget(NAV, 'l')).toBeNull();
  });

  it('REQ-254: J and K start at an end, step from the focused row and stop at the ends', () => {
    const main = document.createElement('main');
    main.innerHTML =
      '<table><tbody>' +
      '<tr><td><a href="#/runs/a">a</a><button>copy</button></td></tr>' +
      '<tr><td>no link</td></tr>' +
      '<tr><td><a href="#/runs/b">b</a></td></tr>' +
      '</tbody></table>';
    const targets = rowTargets(main);
    expect(targets.map((t) => t.textContent)).toEqual(['a', 'b']);
    const [a, b] = targets;
    expect(nextRow(targets, null, 1)).toBe(a);
    expect(nextRow(targets, null, -1)).toBe(b);
    // Focus on the row's copy button still counts as being in that row.
    expect(nextRow(targets, main.querySelector('button'), 1)).toBe(b);
    expect(nextRow(targets, b ?? null, 1)).toBeNull();
    expect(nextRow([], null, 1)).toBeNull();
    // A nested list's link is listed once, so J can't get stuck on it.
    const nested = document.createElement('main');
    nested.innerHTML = '<ul><li><ul><li><a href="#/x">x</a></li></ul></li></ul>';
    expect(rowTargets(nested)).toHaveLength(1);
  });

  it('REQ-254: palette words match in any order, and Appearance comes only with Settings', () => {
    const all = commandsFor(NAV, 'developer');
    expect(filterCommands(all, 'appearance to').map((c) => c.label)).toEqual(['Go to Appearance']);
    // Admin pages depend on role and deployment, so the palette leaves them to Settings.
    expect(all.some((c) => c.label.includes('API keys'))).toBe(false);
    expect(filterCommands(all, '  ').length).toBe(all.length);
    expect(all.find((c) => c.id === 'view')?.label).toBe('Switch to Simple view');
    expect(commandsFor(NAV, 'simple').find((c) => c.id === 'view')?.label).toBe(
      'Switch to Developer view',
    );
    const noSettings = commandsFor(NAV.slice(0, 2), 'developer');
    expect(noSettings.some((c) => c.label === 'Go to Appearance')).toBe(false);
    expect(noSettings.find((c) => c.label === 'Go to Runs')?.hint).toBe('G R');
  });
});
