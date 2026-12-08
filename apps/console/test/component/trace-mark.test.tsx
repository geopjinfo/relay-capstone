// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TraceMark } from '../../src/components/trace-mark.js';

// jsdom gives import.meta.url an http scheme, so the file is found from the working directory.
const css = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/global.css'),
  'utf8',
);

describe('Trace mark (REQ-305)', () => {
  it('REQ-305: is decoration in the text colour, with no fixed colour', () => {
    const { container } = render(<TraceMark />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    const colours = [...container.querySelectorAll('[fill], [stroke]')].flatMap((el) =>
      ['fill', 'stroke'].map((name) => el.getAttribute(name)).filter((v) => v !== null),
    );
    expect(new Set(colours)).toEqual(new Set(['none', 'currentColor']));
    expect(svg).not.toHaveClass('trace-plot');
  });

  it('REQ-305: plots once on load in eight steps, then the current step arrives', () => {
    const { container } = render(<TraceMark plot />);
    expect(container.querySelector('svg')).toHaveClass('trace-plot');
    expect(container.querySelector('path')).toHaveAttribute('pathLength', '1');
    expect(css).toMatch(
      /\.trace-plot path \{[^}]*animation: trace-plot calc\(var\(--dur-watch\) \* 4\) var\(--ease-progress\) 1 both;/,
    );
    expect(css).toMatch(
      /\.trace-plot \.trace-current \{[^}]*animation: trace-arrive var\(--dur-fast\) var\(--ease\) calc\(var\(--dur-watch\) \* 4\) 1 both;/,
    );
  });

  it('REQ-305: the motion preference cuts the plot like any other motion (REQ-348)', () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*:root:not\(\[data-motion='full'\]\) \.trace-plot \* \{\s*animation: none;/,
    );
    expect(css).toMatch(/:root\[data-motion='reduced'\] \.trace-plot \* \{\s*animation: none;/);
  });
});
