// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hideGettingStarted,
  markBuilderOpened,
  markSampleRunSeen,
  showGettingStarted,
  useGettingStartedPrefs,
} from '../../../src/getting-started/checklist.js';

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('getting-started prefs', () => {
  it('REQ-365: hide, show and the two browser-only marks persist in localStorage', () => {
    const { result } = renderHook(() => useGettingStartedPrefs());
    expect(result.current).toEqual({ dismissed: false, sampleSeen: false, builderOpened: false });
    act(() => {
      hideGettingStarted();
      markSampleRunSeen();
      markBuilderOpened();
    });
    expect(result.current).toEqual({ dismissed: true, sampleSeen: true, builderOpened: true });
    expect(window.localStorage.getItem('relay.gettingStarted.dismissed')).toBe('true');
    act(() => {
      showGettingStarted();
    });
    expect(result.current.dismissed).toBe(false);
    expect(window.localStorage.getItem('relay.gettingStarted.dismissed')).toBeNull();
  });

  it("REQ-365: another tab's change shows here", () => {
    const { result } = renderHook(() => useGettingStartedPrefs());
    act(() => {
      window.localStorage.setItem('relay.gettingStarted.dismissed', 'true');
      window.dispatchEvent(new StorageEvent('storage', { key: 'relay.gettingStarted.dismissed' }));
    });
    expect(result.current.dismissed).toBe(true);
  });

  it('REQ-365: with storage full, so only writes fail, Hide still hides for the session', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const { result } = renderHook(() => useGettingStartedPrefs());
    act(() => {
      hideGettingStarted();
    });
    expect(result.current.dismissed).toBe(true);
    expect(window.localStorage.getItem('relay.gettingStarted.dismissed')).toBeNull();
    act(() => {
      showGettingStarted();
    });
    expect(result.current.dismissed).toBe(false);
  });

  it('REQ-365: with storage off the list shows and nothing throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const { result } = renderHook(() => useGettingStartedPrefs());
    expect(result.current.dismissed).toBe(false);
    expect(() => {
      act(() => {
        hideGettingStarted();
      });
    }).not.toThrow();
    // Held in memory for the session, so Hide still hides.
    expect(result.current.dismissed).toBe(true);
    act(() => {
      showGettingStarted();
    });
    expect(result.current.dismissed).toBe(false);
  });
});
