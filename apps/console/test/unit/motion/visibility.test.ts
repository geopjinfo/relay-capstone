// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { animate } from '../../../src/motion/animate.js';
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
let animations: FakeAnimation[] = [];

function setVisibility(value: DocumentVisibilityState): void {
  visibility = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  visibility = 'visible';
  animations = [];
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
  Object.defineProperty(document, 'getAnimations', {
    configurable: true,
    value: () => animations,
  });
});

afterEach(() => {
  Reflect.deleteProperty(document, 'getAnimations');
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('motion while hidden (REQ-356)', () => {
  it('REQ-356: a hidden tab pauses running animations and resumes only those', () => {
    const running = new FakeAnimation('running');
    const pausedByCaller = new FakeAnimation('paused');
    animations = [running, pausedByCaller];
    const stop = pauseWhileHidden(document);
    setVisibility('hidden');
    expect(running.playState).toBe('paused');
    expect(document.documentElement.dataset.visibility).toBe('hidden');
    setVisibility('visible');
    expect(running.playState).toBe('running');
    expect(pausedByCaller.playState).toBe('paused');
    expect(document.documentElement.dataset.visibility).toBeUndefined();
    stop();
  });

  it('REQ-356: a second hidden event keeps the first list, so everything still resumes', () => {
    const running = new FakeAnimation('running');
    animations = [running];
    const stop = pauseWhileHidden(document);
    setVisibility('hidden');
    setVisibility('hidden');
    setVisibility('visible');
    expect(running.playState).toBe('running');
    stop();
  });

  it('REQ-356: stopping while hidden resumes what it paused', () => {
    const running = new FakeAnimation('running');
    animations = [running];
    const stop = pauseWhileHidden(document);
    setVisibility('hidden');
    stop();
    expect(running.playState).toBe('running');
    expect(document.documentElement.dataset.visibility).toBeUndefined();
  });

  it('REQ-356: the motion wrappers start nothing while the tab is hidden', async () => {
    visibility = 'hidden';
    const el = document.createElement('div');
    const handle = animate(el, { opacity: [0, 1] }, { speed: 'base' });
    await expect(handle.finished).resolves.toBeUndefined();
    expect(el.getAttribute('style')).toBeNull();
  });
});
