import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOTION } from '../../../src/motion/tokens.js';

const CSS = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/builder/canvas.css'),
  'utf8',
);
const flat = CSS.replace(/\s+/g, ' ');

describe('builder canvas motion styles (REQ-355)', () => {
  it('REQ-355: the glide, the card fade-in and the link draw-in each play once', () => {
    expect(flat).toContain(
      '.graph-canvas.canvas-settle .react-flow__node:not(.dragging) { transition: transform var(--dur-base) var(--ease); }',
    );
    expect(flat).toContain('animation: canvas-arrive var(--dur-base) var(--ease) 1 both;');
    // Four steps of a quarter each, started once the glide is over.
    expect(flat).toContain(
      'animation: edge-arrive var(--dur-watch) steps(4, end) var(--dur-base) 1 both;',
    );
    for (const p of ['a', 'b']) {
      expect(flat).toContain(
        `.graph-canvas.canvas-settle-${p} .react-flow__edges { animation: links-return-${p} calc(var(--dur-base) + var(--dur-fast)) linear 1 both; }`,
      );
    }
  });

  it('REQ-355: reduced motion, from the system or the setting, cuts every part of it', () => {
    const cut = [
      ['.graph-canvas.canvas-settle .react-flow__node', 'transition: none;'],
      ['.graph-canvas.canvas-settle .react-flow__edges', 'animation: none;'],
      ['.react-flow__node.canvas-arrive', 'animation: none;'],
      ['.graph-edge-arrive', 'animation: none;'],
    ] as const;
    for (const [selector, rule] of cut) {
      const at = flat.indexOf(`:root[data-motion='reduced'] ${selector}`);
      expect(at).toBeGreaterThan(-1);
      expect(flat.slice(at, flat.indexOf('}', at))).toContain(rule);
    }
    const media = /@media \(prefers-reduced-motion: reduce\) \{(.*?)\} \}/g;
    const blocks = [...flat.matchAll(media)].map((m) => m[1] ?? '').join(' ');
    for (const [selector] of cut) {
      expect(blocks).toContain(`:root:not([data-motion='full']) ${selector}`);
      expect(flat).toContain(`:root[data-motion='reduced'] ${selector}`);
    }
  });

  it('REQ-355: a drafted workflow has all arrived within a second', () => {
    const last = Math.max(
      ...[
        ...CSS.matchAll(
          /describe-arrive-(\d+) \{\s*animation-delay: calc\(var\(--dur-fast\) \* (\d+)\)/g,
        ),
      ].map((m) => Number(m[2])),
    );
    expect(last).toBe(7);
    expect(last * MOTION.fast + MOTION.base).toBeLessThanOrEqual(1000);
  });
});
