// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyStoredPreferences,
  followPreferencesFromOtherTabs,
  savePreference,
} from '../../../src/app/settings.js';
import { prefersReducedMotion } from '../../../src/motion/reduced.js';

const html = document.documentElement;

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  delete html.dataset.theme;
  delete html.dataset.motion;
  delete html.dataset.view;
});

const otherTab = (key: string | null, newValue: string | null): void => {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
};

describe('motion preference (REQ-348)', () => {
  it('REQ-348: the saved motion choice reaches <html> and prefersReducedMotion on boot', () => {
    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    applyStoredPreferences();
    expect(html.dataset.motion).toBe('reduced');
    expect(prefersReducedMotion()).toBe(true);

    window.localStorage.setItem('relay.appearance.motion', 'full');
    applyStoredPreferences();
    expect(prefersReducedMotion()).toBe(false);
  });

  it('REQ-348: with nothing saved, or a value it does not know, motion follows the system', () => {
    applyStoredPreferences();
    expect(html.dataset).toMatchObject({ theme: 'system', motion: 'system', view: 'developer' });
    window.localStorage.setItem('relay.appearance.motion', 'fast');
    applyStoredPreferences();
    expect(html.dataset.motion).toBe('system');
    savePreference('motion', 'fast');
    expect(html.dataset.motion).toBe('system');
    expect(window.localStorage.getItem('relay.appearance.motion')).toBe('fast');
  });

  it('REQ-348: blocked storage still boots on the defaults and applies a choice for the visit', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    applyStoredPreferences();
    expect(html.dataset.motion).toBe('system');
    savePreference('motion', 'reduced');
    expect(html.dataset.motion).toBe('reduced');
  });

  it('REQ-348: a choice made in another tab applies here, and a cleared storage resets it', () => {
    const stop = followPreferencesFromOtherTabs(window);
    applyStoredPreferences();
    otherTab('relay.appearance.motion', 'reduced');
    expect(html.dataset.motion).toBe('reduced');
    otherTab('relay.saved-views.runs', 'full');
    expect(html.dataset.motion).toBe('reduced');
    // An unknown value reads as nothing saved, as it would on the next boot.
    otherTab('relay.appearance.motion', 'sideways');
    expect(html.dataset.motion).toBe('system');
    otherTab('relay.appearance.motion', 'full');
    otherTab(null, null);
    expect(html.dataset).toMatchObject({ theme: 'system', motion: 'system', view: 'developer' });
    stop();
    otherTab('relay.appearance.motion', 'reduced');
    expect(html.dataset.motion).toBe('system');
  });

  it('REQ-348: main.tsx applies the saved choices before it renders anything', () => {
    // jsdom can't resolve import.meta.url to a file, so find main.tsx from the root or the app.
    const path = ['apps/console/src/main.tsx', 'src/main.tsx']
      .map((p) => resolve(process.cwd(), p))
      .find((p) => existsSync(p));
    if (path === undefined) throw new Error('main.tsx not found from the working directory');
    const main = readFileSync(path, 'utf8');
    const applied = main.indexOf('applyStoredPreferences();');
    expect(applied).toBeGreaterThan(-1);
    expect(main.indexOf('followPreferencesFromOtherTabs(window);')).toBeGreaterThan(-1);
    expect(applied).toBeLessThan(main.indexOf('createRoot('));
  });
});
