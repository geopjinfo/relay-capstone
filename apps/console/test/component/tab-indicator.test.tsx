// @vitest-environment jsdom
import '../support/dom.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FieldsWithJson } from '../../src/components/fields-with-json.js';
import { axeViolations } from '../support/axe.js';

describe('sliding tab underline (D-2280)', () => {
  it('REQ-360: one indicator sits in the tab list and stays as the active tab changes', async () => {
    const user = userEvent.setup();
    const { container } = render(<FieldsWithJson value={{ a: 1 }} label="Output" />);
    const list = screen.getByRole('tablist', { name: 'Output views' });
    const indicator = list.querySelector('[data-tab-indicator]');
    expect(indicator).not.toBeNull();
    expect(indicator).toHaveClass(
      'tab-indicator',
      'absolute',
      'bg-accent',
      'w-(--active-tab-width)',
    );
    expect(list).toHaveClass('relative');
    // The tabs no longer draw their own underline; the indicator does.
    expect(screen.getByRole('tab', { name: 'Fields' }).className).not.toMatch(/border-accent/);
    await user.click(screen.getByRole('tab', { name: 'JSON' }));
    expect(screen.getByRole('tab', { name: 'JSON' })).toHaveAttribute('aria-selected', 'true');
    expect(list.querySelectorAll('[data-tab-indicator]')).toHaveLength(1);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-360: the underline eases its position only, and jumps under cut motion', () => {
    const css = readFileSync(
      join(process.cwd(), 'apps/console/src/styles/global.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(
      /\.tab-indicator \{\s*transition: translate var\(--dur-base\) var\(--ease\);\s*@variant motion-cut \{\s*transition: none;/,
    );
  });
});
