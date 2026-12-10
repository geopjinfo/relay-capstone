// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { viewActionFor, viewDuration } from '../../../src/builder/canvas-view.js';
import { MOTION } from '../../../src/motion/tokens.js';

function press(key: string, init: KeyboardEventInit = {}, target?: HTMLElement): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  if (target !== undefined) Object.defineProperty(event, 'target', { value: target });
  return event;
}

afterEach(() => {
  delete document.documentElement.dataset.motion;
});

describe('canvas view keys (REQ-515)', () => {
  it('REQ-515: maps equals, plus, minus, 0 and F, and nothing else', () => {
    expect(viewActionFor(press('='))).toBe('in');
    expect(viewActionFor(press('+', { shiftKey: true }))).toBe('in');
    expect(viewActionFor(press('-'))).toBe('out');
    expect(viewActionFor(press('0'))).toBe('actual');
    expect(viewActionFor(press('f'))).toBe('fit');
    expect(viewActionFor(press('F', { shiftKey: true }))).toBe('fit');
    expect(viewActionFor(press('g'))).toBeNull();
    expect(viewActionFor(press('1'))).toBeNull();
  });

  it('REQ-515: leaves modifiers, typing and handled keys alone', () => {
    expect(viewActionFor(press('=', { ctrlKey: true }))).toBeNull();
    expect(viewActionFor(press('-', { metaKey: true }))).toBeNull();
    expect(viewActionFor(press('0', { altKey: true }))).toBeNull();
    expect(viewActionFor(press('f', { isComposing: true }))).toBeNull();
    const handled = press('=');
    handled.preventDefault();
    expect(viewActionFor(handled)).toBeNull();
    expect(viewActionFor(press('f', {}, document.createElement('input')))).toBeNull();
    expect(viewActionFor(press('f', {}, document.createElement('textarea')))).toBeNull();
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    expect(viewActionFor(press('f', {}, checkbox))).toBe('fit');
  });

  it('REQ-515: moves take the base motion token, and none with reduced motion', () => {
    document.documentElement.dataset.motion = 'full';
    expect(viewDuration()).toBe(MOTION.base);
    document.documentElement.dataset.motion = 'reduced';
    expect(viewDuration()).toBe(0);
  });

  it('REQ-515: the minimap hides on a narrow canvas, measured by the canvas, not the window', () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../src/builder/canvas.css'),
      'utf8',
    );
    expect(css).toMatch(/\.graph-canvas \{\s*container-type: inline-size;/);
    expect(css).toMatch(
      /@container \(max-width: 30rem\) \{\s*\.graph-canvas \.react-flow__minimap \{\s*display: none;/,
    );
  });

  it('REQ-315: the minimap is a small, quiet corner map: 120 px wide, light nodes, the view outlined', () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../src/builder/canvas.css'),
      'utf8',
    );
    expect(css).toMatch(/\.react-flow__minimap svg \{\s*width: 120px;\s*height: 80px;/);
    expect(css).toContain('--xy-minimap-node-background-color: var(--border);');
    expect(css).toContain('--xy-minimap-mask-stroke-color: var(--border-strong);');
    expect(css).not.toMatch(/--xy-minimap-mask-background-color: [^;]*--accent/);
  });
});
