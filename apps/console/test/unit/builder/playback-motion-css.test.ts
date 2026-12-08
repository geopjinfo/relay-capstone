import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../../src/builder/canvas.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`no rule ${selector}`);
  return css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
}

describe('playback motion styles (REQ-354)', () => {
  it('REQ-354: taken edges are drawn in the accent', () => {
    expect(rule('.graph-edge-taken .react-flow__edge-path')).toMatch(/stroke:\s*var\(--accent\)/);
  });

  it('REQ-354: the latest edge plots in four steps, with two names so a loop replays it', () => {
    expect(rule('.graph-edge-latest .react-flow__edge-path')).toMatch(
      /animation:\s*edge-trace-a\s.*steps\(4, end\)\s+1\s/,
    );
    expect(rule('.graph-edge-trace-b .react-flow__edge-path')).toMatch(
      /animation-name:\s*edge-trace-b/,
    );
    expect(css).toMatch(/@keyframes edge-trace-a/);
    expect(css).toMatch(/@keyframes edge-trace-b/);
  });

  it('REQ-354: the halo pulses three times over a still ring, animating only transform and opacity', () => {
    expect(rule(".graph-card[data-halo='true']")).toMatch(/box-shadow:/);
    expect(rule(".graph-card[data-halo='true']::after")).toMatch(
      /animation:\s*approval-halo\s[^;]*\s3\s+both/,
    );
    const frames = css.slice(css.indexOf('@keyframes approval-halo'));
    const body = frames.slice(0, frames.indexOf('}\n}') + 3);
    const props = [...body.matchAll(/([a-z-]+):/g)].map((m) => m[1]);
    expect(new Set(props)).toEqual(new Set(['transform', 'opacity']));
  });

  it('REQ-354: the motion preference turns the trace and the halo pulse off', () => {
    const cut = [
      ":root:not([data-motion='full']) .graph-edge-latest .react-flow__edge-path",
      ":root:not([data-motion='full']) .graph-card[data-halo='true']::after",
      ":root[data-motion='reduced'] .graph-edge-latest .react-flow__edge-path",
      ":root[data-motion='reduced'] .graph-card[data-halo='true']::after",
    ];
    for (const selector of cut) {
      const at = css.indexOf(selector);
      expect(at, selector).toBeGreaterThan(-1);
      expect(css.slice(at, css.indexOf('}', at))).toMatch(/animation:\s*none/);
    }
    expect(css.indexOf('@media (prefers-reduced-motion: reduce)')).toBeLessThan(
      css.indexOf(cut[0] ?? ''),
    );
  });
});
