// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen } from '@testing-library/react';
import type { AiSpendForecast } from '@relay/contract';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { meterGeometry, meterText, MonthMeter } from '../../src/routes/month-meter.js';
import { axeViolations } from '../support/axe.js';

function forecast(
  mtd: string,
  projected: string | null,
  budget: string | null,
  range: [string, string] | null = null,
): AiSpendForecast {
  return {
    as_of: '2026-11-20T10:00:00.000Z',
    month_start: '2026-11-01',
    month_end: '2026-11-30',
    history_days: 28,
    total: {
      month_to_date_micros: mtd,
      projected_micros: projected,
      low_micros: range?.[0] ?? null,
      high_micros: range?.[1] ?? null,
    },
    workflows: [],
    models: [],
    budgets:
      budget === null
        ? []
        : [
            {
              scope: 'workspace',
              workflow_id: '',
              limit_micros: budget,
              spent_micros: mtd,
              status: 'within',
              hit_on: null,
            },
          ],
  };
}

const mark = (name: string) => document.querySelector(`[data-meter="${name}"]`);

describe('AI usage month meter', () => {
  it('REQ-429: spent, projected, range and budget sit on one scale running a tenth past the largest', () => {
    const g = meterGeometry(
      forecast('40000000', '80000000', '100000000', ['70000000', '90000000']),
    );
    // Scale = 100 + 10 = 110 dollars.
    expect(g).toEqual({
      spent: 36.36,
      projected: 72.72,
      low: 63.63,
      high: 81.81,
      budget: 90.9,
      over: false,
    });
    expect(meterGeometry(forecast('0', null, null))).toBeNull();
  });

  it('REQ-429: a projection past the budget marks it over, and the budget pulses', () => {
    expect(meterGeometry(forecast('40000000', '120000000', '100000000'))?.over).toBe(true);
    render(<MonthMeter forecast={forecast('40000000', '120000000', '100000000')} />);
    expect(mark('budget')).toHaveClass('meter-pulse', 'stroke-danger-solid');
    expect(mark('spent')).toHaveClass('meter-grow');
    expect(mark('projected')).toHaveClass('meter-later');
  });

  it('REQ-429: within budget the rule stays ink and still; without history there is no projection', async () => {
    const { container } = render(
      <main>
        <MonthMeter forecast={forecast('40000000', null, '100000000')} />
      </main>,
    );
    expect(mark('budget')).toHaveClass('stroke-fg');
    expect(mark('budget')).not.toHaveClass('meter-pulse');
    expect(mark('projected')).toBeNull();
    const text = '$40.00 spent so far, against a $100.00 budget.';
    expect(screen.getByRole('img', { name: text })).toBeInTheDocument();
    expect(screen.getByText(text, { selector: 'figcaption' })).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-429: reaching the budget exactly counts as over, as the api counts it', () => {
    expect(meterGeometry(forecast('40000000', '100000000', '100000000'))?.over).toBe(true);
    expect(meterGeometry(forecast('40000000', '99999999', '100000000'))?.over).toBe(false);
    // Spend already past the budget, with no projection yet.
    expect(meterGeometry(forecast('120000000', null, '100000000'))?.over).toBe(true);
  });

  it('REQ-429: over budget says so in words, read once, and passes axe', async () => {
    const { container } = render(
      <main>
        <MonthMeter forecast={forecast('40000000', '120000000', '100000000')} />
      </main>,
    );
    const img = screen.getByRole('img');
    expect(img).toHaveAccessibleName(/Projected to reach the budget\.$/);
    // Named by the caption, not a copy of it.
    expect(img).not.toHaveAttribute('aria-label');
    expect(img.getAttribute('aria-labelledby')).toBe(container.querySelector('figcaption')?.id);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-429: nothing is drawn with no spend, projection or budget', () => {
    const { container } = render(<MonthMeter forecast={forecast('0', null, null)} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('REQ-429: the likely range shows even when the projection equals the spend', () => {
    render(
      <MonthMeter forecast={forecast('80000000', '80000000', null, ['70000000', '90000000'])} />,
    );
    expect(mark('projected')).toBeNull();
    expect(mark('range')).toBeInTheDocument();
  });

  it('REQ-429: the sentence names spend, projection and budget', () => {
    expect(meterText(forecast('40000000', '80000000', '100000000'))).toMatch(
      /^\$40\.00 spent so far, \$80\.00 projected by .+, against a \$100\.00 budget\.$/,
    );
    expect(meterText(forecast('40000000', '100000000', '100000000'))).toMatch(
      / Projected to reach the budget\.$/,
    );
    expect(meterText(forecast('120000000', null, '100000000'))).toMatch(/ Budget reached\.$/);
  });

  it('REQ-348: the meter grows, fades and pulses once, and cut motion shows the end state', () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../src/styles/global.css'),
      'utf8',
    );
    for (const name of ['meter-grow', 'meter-later', 'meter-pulse']) {
      expect(css).toMatch(
        new RegExp(
          `\\.${name} \\{[^}]*animation: ${name} [^;]* 1 both;\\s*@variant motion-cut \\{\\s*animation: none;`,
        ),
      );
    }
  });
});
