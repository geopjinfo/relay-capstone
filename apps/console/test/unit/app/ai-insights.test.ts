import { describe, expect, it } from 'vitest';
import { changeText, suggestionText, weekText } from '../../../src/app/ai-insights.js';

// REQ-599 part four, D-1743: the panel's sentences.

describe('ai insights text', () => {
  it('REQ-599: says the change against the week before in either direction, or that nothing was spent', () => {
    expect(changeText(23, '10000000')).toBe('Up 23% from $10.00 the week before.');
    expect(changeText(-40, '10000000')).toBe('Down 40% from $10.00 the week before.');
    expect(changeText(0, '10000000')).toBe('The same as the week before ($10.00).');
    expect(changeText(null, '0')).toBe('Nothing was spent the week before.');
    expect(weekText('2026-12-28', '2027-01-03')).toBe('Dec 28 to Jan 3');
  });

  it('REQ-599: words a reached workspace budget and a single open flag', () => {
    expect(
      suggestionText({
        kind: 'budget_change',
        workflow_id: null,
        status: 'hit',
        hit_on: null,
        link: '#/ai/usage',
      }),
    ).toBe('The workspace budget was reached. Review it or the spend behind it.');
    expect(suggestionText({ kind: 'review_anomalies', count: 1, link: '#/ai/usage' })).toBe(
      '1 spend flag is waiting to be reviewed.',
    );
  });
});
