import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const flat = readFileSync(
  join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/global.css'),
  'utf8',
).replace(/\s+/g, ' ');

describe('KPI and chart motion styles (REQ-357)', () => {
  it('REQ-357: bars grow from the baseline in four steps within 240 ms, and a new range fades in', () => {
    expect(flat).toContain(
      '.chart-enter-grow svg g { transform-box: fill-box; transform-origin: 50% 100%; animation: chart-grow var(--dur-watch) steps(4, end) 1 both; }',
    );
    expect(flat).toMatch(/@keyframes chart-grow \{ from \{ scale: 1 0; \} to \{ scale: 1 1; \} \}/);
    expect(flat).toContain(
      '.chart-enter-fade { animation: chart-fade var(--dur-base) var(--ease) 1 both; }',
    );
  });

  it('REQ-357: reduced motion, from the system or the setting, shows the chart at once', () => {
    for (const root of [":root:not([data-motion='full'])", ":root[data-motion='reduced']"]) {
      expect(flat).toContain(
        `${root} .chart-enter-grow svg g, ${root} .chart-enter-fade { animation: none; }`,
      );
    }
  });
});
