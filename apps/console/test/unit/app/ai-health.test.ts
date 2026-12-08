import { describe, expect, it } from 'vitest';
import { enumLabel, share, spreadText } from '../../../src/app/ai-health.js';

describe('AI step health text (REQ-376)', () => {
  it('REQ-376: enum values read as written in the schema, and shares carry their counts', () => {
    expect([enumLabel('"low"'), enumLabel('1'), enumLabel('true'), enumLabel('not json')]).toEqual([
      'low',
      '1',
      'true',
      'not json',
    ]);
    expect([share(0, 10), share(1, 3), share(10, 10)]).toEqual(['0', '33.3% (1)', '100% (10)']);
    expect(
      spreadText({
        field: 'p',
        values: [
          { value: '"a"', count: 2 },
          { value: '2', count: 0 },
        ],
        other: 0,
      }),
    ).toBe('a 2, 2 0');
  });
});
