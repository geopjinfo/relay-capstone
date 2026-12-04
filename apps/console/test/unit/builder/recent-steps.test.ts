// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { readRecent, rememberStep } from '../../../src/builder/recent-steps.js';

const KEY = 'relay.builder.recent-steps';

describe('recent steps', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('REQ-513: keeps the last five picked types, newest first, each once', () => {
    for (const t of ['a', 'b', 'c', 'd', 'e', 'f', 'b']) rememberStep(t);
    expect(readRecent()).toEqual(['b', 'f', 'e', 'd', 'c']);
  });

  it('REQ-513: reads anything malformed in storage as no recent steps', () => {
    window.localStorage.setItem(KEY, '{not json');
    expect(readRecent()).toEqual([]);
    window.localStorage.setItem(KEY, '{"a":1}');
    expect(readRecent()).toEqual([]);
    window.localStorage.setItem(KEY, JSON.stringify(['ok', 3, null, 'ok', '']));
    expect(readRecent()).toEqual(['ok']);
  });

  it('REQ-513: a blocked storage still hands back the new list', () => {
    const real = window.localStorage;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    try {
      expect(readRecent()).toEqual([]);
      expect(rememberStep('delay')).toEqual(['delay']);
    } finally {
      Object.defineProperty(window, 'localStorage', { configurable: true, value: real });
    }
  });
});
