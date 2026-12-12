import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const flat = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/global.css'),
  'utf8',
).replace(/\s+/g, ' ');

describe('drag feedback styles (REQ-358)', () => {
  it('REQ-358: lift, settle and snap-back run on the motion tokens, once each', () => {
    expect(flat).toContain('.saved-view { transition: translate var(--dur-instant) var(--ease); }');
    expect(flat).toContain(".saved-view[data-drag='lifted'] { translate: 0 -2px;");
    expect(flat).toContain('animation: view-settle var(--dur-base) var(--ease) 1 both;');
    expect(flat).toContain('animation: view-snap-back var(--dur-fast) var(--ease) 1 both;');
  });

  it('REQ-358: a view that lands again mid-tint swaps to a twin animation, so the tint restarts', () => {
    expect(flat).toContain(
      ".saved-view[data-landed='settle'][data-again] { animation-name: view-settle-again; }",
    );
    expect(flat).toContain(
      ".saved-view[data-landed='snap-back'][data-again] { animation-name: view-snap-back-again; }",
    );
    const body = (name: string): string =>
      flat
        .slice(flat.indexOf(`@keyframes ${name} {`))
        .replace(/^@keyframes \S+ /, '')
        .split('} }')[0] ?? '';
    expect(body('view-settle')).toContain('background-color: var(--status-running-bg)');
    expect(body('view-settle-again')).toBe(body('view-settle'));
    expect(body('view-snap-back-again')).toBe(body('view-snap-back'));
    // The twins sit before the reduced-motion rules, whose `animation: none` must still win.
    expect(flat.indexOf('[data-again] { animation-name')).toBeLessThan(
      flat.indexOf(":root[data-motion='reduced'] .saved-view {"),
    );
  });

  it('REQ-358: reduced motion, from the system or the setting, cuts the lift, settle and snap-back', () => {
    expect(flat).toContain(
      ":root:not([data-motion='full']) .saved-view { transition: none; animation: none; }",
    );
    expect(flat).toContain(
      ":root[data-motion='reduced'] .saved-view { transition: none; animation: none; }",
    );
    expect(flat).toContain(
      ":root:not([data-motion='full']) .saved-view[data-drag='lifted'] { translate: none; }",
    );
    expect(flat).toContain(
      ":root[data-motion='reduced'] .saved-view[data-drag='lifted'] { translate: none; }",
    );
  });
});
