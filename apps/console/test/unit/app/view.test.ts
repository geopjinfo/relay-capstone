// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followPreferencesFromOtherTabs, savePreference } from '../../../src/app/settings.js';
import { currentView, isViewShortcut, subscribeView, toggleView } from '../../../src/app/view.js';

const html = document.documentElement;

afterEach(() => {
  window.localStorage.clear();
  delete html.dataset.view;
  document.body.replaceChildren();
});

const key = (init: KeyboardEventInit, target: Element = document.body): KeyboardEvent => {
  const event = new KeyboardEvent('keydown', { key: 'D', shiftKey: true, ...init });
  Object.defineProperty(event, 'target', { value: target });
  return event;
};

describe('Simple and Developer view (REQ-359)', () => {
  it('REQ-359: the view is Developer unless <html> says simple', () => {
    expect(currentView()).toBe('developer');
    html.dataset.view = 'simple';
    expect(currentView()).toBe('simple');
    html.dataset.view = 'something-else';
    expect(currentView()).toBe('developer');
  });

  it('REQ-359: toggling switches, saves the choice and tells subscribers', () => {
    const listener = vi.fn();
    const stop = subscribeView(listener);
    expect(toggleView()).toBe('simple');
    expect(html.dataset.view).toBe('simple');
    expect(window.localStorage.getItem('relay.appearance.view')).toBe('simple');
    expect(toggleView()).toBe('developer');
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    toggleView();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('REQ-359: subscribers hear Appearance and another tab, not only the shortcut', () => {
    const listener = vi.fn();
    const stop = subscribeView(listener);
    savePreference('view', 'simple');
    const follow = followPreferencesFromOtherTabs(window);
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'relay.appearance.view', newValue: 'developer' }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
    expect(currentView()).toBe('developer');
    follow();
    stop();
  });

  it('REQ-359: Shift+D is the shortcut, in either letter case', () => {
    expect(isViewShortcut(key({}))).toBe(true);
    expect(isViewShortcut(key({ key: 'd' }))).toBe(true);
    expect(isViewShortcut(key({ shiftKey: false, key: 'd' }))).toBe(false);
    expect(isViewShortcut(key({ key: 'E' }))).toBe(false);
  });

  it('REQ-359: Shift+D is ignored with Ctrl, Alt or Meta, on a repeat, once handled, or while typing', () => {
    expect(isViewShortcut(key({ ctrlKey: true }))).toBe(false);
    expect(isViewShortcut(key({ altKey: true }))).toBe(false);
    expect(isViewShortcut(key({ metaKey: true }))).toBe(false);
    expect(isViewShortcut(key({ repeat: true }))).toBe(false);
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    document.body.append(editable);
    for (const field of [
      document.createElement('input'),
      document.createElement('textarea'),
      document.createElement('select'),
      editable,
    ]) {
      expect(isViewShortcut(key({}, field))).toBe(false);
    }
    const bare = document.createElement('div');
    bare.setAttribute('contenteditable', '');
    document.body.append(bare);
    expect(isViewShortcut(key({}, bare))).toBe(false);
    const handled = key({ cancelable: true });
    handled.preventDefault();
    expect(isViewShortcut(handled)).toBe(false);
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    expect(isViewShortcut(key({}, checkbox))).toBe(true);
  });
});
