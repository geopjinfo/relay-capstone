// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { pauseWhileHidden } from '../../../src/motion/visibility.js';

class FakeAnimation {
  playState: AnimationPlayState;
  constructor(state: AnimationPlayState) {
    this.playState = state;
  }
  pause(): void {
    this.playState = 'paused';
  }
  play(): void {
    this.playState = 'running';
  }
}

let visibility: DocumentVisibilityState = 'visible';
const running = new FakeAnimation('running');
const pausedByCaller = new FakeAnimation('paused');

function setVisibility(value: DocumentVisibilityState): void {
  visibility = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => {
  Reflect.deleteProperty(document, 'getAnimations');
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('motion while hidden (REQ-356)', () => {
  it('REQ-356: a hidden tab pauses running animations and resumes only those', () => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    Object.defineProperty(document, 'getAnimations', {
      configurable: true,
      value: () => [running, pausedByCaller],
    });
    const stop = pauseWhileHidden(document);
    setVisibility('hidden');
    expect(running.playState).toBe('paused');
    setVisibility('visible');
    expect(running.playState).toBe('running');
    expect(pausedByCaller.playState).toBe('paused');
    stop();
    setVisibility('hidden');
    expect(running.playState).toBe('running');
  });
});
