// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StatusChip } from '../../src/components/status-chip.js';

const content = (): Element | null => document.querySelector('[data-chip-content]');

describe('status chip cross-fade (D-2279)', () => {
  it('REQ-352: a chip draws still at first and fades its icon and words in when its status changes', () => {
    const { rerender } = render(<StatusChip status="running" />);
    expect(content()).not.toHaveClass('chip-swap');
    const before = content();
    rerender(<StatusChip status="running" />);
    expect(content()).toBe(before);
    rerender(<StatusChip status="succeeded" />);
    expect(content()).toHaveClass('chip-swap');
    expect(content()).not.toBe(before);
    expect(screen.getByText('succeeded').closest('.status-badge')).toHaveAttribute(
      'data-status',
      'succeeded',
    );
  });

  it('REQ-352: colours cross-fade at the watched step, opacity only for the content, and cut motion swaps at once', () => {
    const css = readFileSync(
      join(process.cwd(), 'apps/console/src/styles/global.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const badge = /\.status-badge \{([^}]*\{[^}]*\}[^}]*)\}/.exec(css)?.[1] ?? '';
    expect(badge).toMatch(
      /transition:\s*color var\(--dur-watch\) var\(--ease\),\s*background-color var\(--dur-watch\) var\(--ease\);/,
    );
    expect(badge).toMatch(/@variant motion-cut \{\s*transition: none;/);
    expect(css).toMatch(/@keyframes chip-swap \{\s*from \{\s*opacity: 0;\s*\}\s*\}/);
    expect(css).toMatch(/\.chip-swap \{[^}]*@variant motion-cut \{\s*animation: none;/);
  });
});
