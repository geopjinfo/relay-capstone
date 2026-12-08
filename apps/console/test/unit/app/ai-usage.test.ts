import { createMemoryHistory } from '@tanstack/react-router';
import type { AiSpend } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  barPercent,
  csvCell,
  cutLists,
  fillDays,
  hitRate,
  microsToDollars,
  parseUsageRange,
  shareOf,
  usageCsv,
  usageParams,
} from '../../../src/app/ai-usage.js';
import { sectionOf, titleFor } from '../../../src/app/page-title.js';
import { createConsoleRouter } from '../../../src/app/route-tree.js';
import { routeFromState } from '../../../src/app/current-route.js';
import { hrefFor, parseHash } from '../../../src/app/router.js';
import { costLedgerEnabled } from '../../../src/hooks/use-profile.js';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');

const totals = {
  calls: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  cost_micros: '0',
  unpriced_calls: 0,
  cache_hits: 0,
};

describe('REQ-418: AI usage page helpers', () => {
  it('REQ-418: #/ai/usage is a route of its own with a title and the AI nav section', () => {
    const route = { name: 'ai_usage' } as const;
    expect(hrefFor(route)).toBe('#/ai/usage');
    for (const hash of ['#/ai/usage', '#/ai/usage?range=7d', '#/ai/usage/x']) {
      const router = createConsoleRouter(
        createMemoryHistory({ initialEntries: [hash.replace(/^#/, '')] }),
      );
      expect(routeFromState(router.state)).toEqual(parseHash(hash));
    }
    expect(parseHash('#/ai/usage')).toEqual(route);
    expect(parseHash('#/ai/usage/x').name).toBe('not_found');
    expect(titleFor(route)).toBe('AI usage · Relay');
    expect(sectionOf(route)).toBe('ai');
  });

  it('REQ-418: the window defaults to 30 days and an unknown range falls back to it', () => {
    expect(parseUsageRange(undefined)).toBe('30d');
    expect(parseUsageRange('7d')).toBe('7d');
    expect(parseUsageRange('1h')).toBe('1h');
    expect(parseUsageRange('90d')).toBe('30d');
    expect(usageParams('24h', NOW).toString()).toBe(
      new URLSearchParams({ from: '2026-12-05T12:00:00.000Z' }).toString(),
    );
    expect(usageParams('30d', NOW).get('from')).toBe('2026-11-06T12:00:00.000Z');
    expect([...usageParams('30d', NOW).keys()]).toEqual(['from']);
  });

  it('REQ-418: the page is on only under production with RELAY_COST_LEDGER on', () => {
    const boot = (profile: 'graded' | 'production', value: boolean) => ({
      profile,
      flags: [
        {
          name: 'RELAY_COST_LEDGER',
          value,
          source: 'env' as const,
          graded: 'forced_off' as const,
          description: 'ledger',
        },
      ],
    });
    expect(costLedgerEnabled(boot('production', true))).toBe(true);
    expect(costLedgerEnabled(boot('production', false))).toBe(false);
    expect(costLedgerEnabled(boot('graded', true))).toBe(false);
    expect(costLedgerEnabled(undefined)).toBe(false);
  });

  it('REQ-418: costs stay exact from micro-dollar digits, with no floating point', () => {
    expect(microsToDollars('0')).toBe('0.000000');
    expect(microsToDollars('1234')).toBe('0.001234');
    expect(microsToDollars('2500000')).toBe('2.500000');
    expect(microsToDollars('000120')).toBe('0.000120');
    expect(microsToDollars('90071992547409931')).toBe('90071992547.409931');
  });

  it('REQ-418: a share is one decimal of the total, rounded down, and a zero total has none', () => {
    expect(shareOf('1', '3')).toBe('33.3%');
    expect(shareOf('2', '3')).toBe('66.6%');
    expect(shareOf('3', '3')).toBe('100.0%');
    expect(shareOf('0', '0')).toBe('—');
    expect(shareOf('90071992547409931', '180143985094819862')).toBe('50.0%');
  });

  it('REQ-418: a cell that a spreadsheet would run as a formula is prefixed and quoting is CSV', () => {
    expect(csvCell('wf_plain')).toBe('wf_plain');
    for (const lead of ['=', '+', '-', '@', '\t', '\r']) {
      expect(csvCell(`${lead}HYPERLINK("x")`)).toMatch(/^"?'/);
    }
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(12)).toBe('12');
  });

  it('REQ-418: the CSV holds the total, every workflow and every run with exact dollars', () => {
    const spend: AiSpend = {
      from: '2026-11-06T12:00:00.000000Z',
      to: '2026-12-06T12:00:00.000000Z',
      total: {
        ...totals,
        calls: 3,
        prompt_tokens: 30,
        completion_tokens: 6,
        cost_micros: '1500000',
        unpriced_calls: 1,
        cache_hits: 0,
      },
      workflows: [
        {
          workflow_id: '=cmd',
          ...totals,
          calls: 3,
          prompt_tokens: 30,
          completion_tokens: 6,
          cost_micros: '1500000',
          unpriced_calls: 1,
          cache_hits: 0,
        },
      ],
      runs: [
        {
          run_id: 'run_a',
          workflow_id: '=cmd',
          ...totals,
          calls: 2,
          prompt_tokens: 20,
          completion_tokens: 4,
          cost_micros: '1000000',
        },
        {
          run_id: 'run_b',
          workflow_id: '=cmd',
          ...totals,
          calls: 1,
          prompt_tokens: 10,
          completion_tokens: 2,
          cost_micros: '500000',
          unpriced_calls: 1,
          cache_hits: 0,
        },
      ],
    };
    expect(usageCsv(spend).split('\r\n')).toEqual([
      'level,workflow_id,run_id,calls,prompt_tokens,completion_tokens,unpriced_calls,cost_usd,from,to',
      'total,,,3,30,6,1,1.500000,2026-11-06T12:00:00.000000Z,2026-12-06T12:00:00.000000Z',
      "workflow,'=cmd,,3,30,6,1,1.500000,2026-11-06T12:00:00.000000Z,2026-12-06T12:00:00.000000Z",
      "run,'=cmd,run_a,2,20,4,0,1.000000,2026-11-06T12:00:00.000000Z,2026-12-06T12:00:00.000000Z",
      "run,'=cmd,run_b,1,10,2,1,0.500000,2026-11-06T12:00:00.000000Z,2026-12-06T12:00:00.000000Z",
      '',
    ]);
  });

  it('REQ-418: a list counts as cut only when it is full and its calls fall short of the total', () => {
    const row = (i: number, calls: number) => ({
      ...totals,
      workflow_id: `wf_${String(i)}`,
      calls,
    });
    const run = (i: number, calls: number) => ({ ...row(i, calls), run_id: `run_${String(i)}` });
    const base = { from: 'a', to: 'b', total: { ...totals, calls: 100 } };
    const full = Array.from({ length: 100 }, (_, i) => row(i, 1));
    expect(cutLists({ ...base, workflows: full, runs: [] })).toBeNull();
    const withMore = { ...base, total: { ...totals, calls: 150 } };
    expect(cutLists({ ...withMore, workflows: full, runs: [] })).toBe('workflows');
    const runs = Array.from({ length: 100 }, (_, i) => run(i, 1));
    expect(cutLists({ ...withMore, workflows: [row(0, 150)], runs })).toBe('runs');
    expect(cutLists({ ...withMore, workflows: full, runs })).toBe('workflows and runs');
  });

  it('REQ-418: every UTC day the window touches is listed, oldest first, with zeros for quiet days', () => {
    const day = (d: string, cost: string) => ({ ...totals, day: d, calls: 1, cost_micros: cost });
    const days = fillDays({
      from: '2026-11-28T15:30:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      days: [day('2026-11-29', '5'), day('2026-12-01', '7')],
    });
    expect(days.map((d) => [d.day, d.cost_micros])).toEqual([
      ['2026-11-28', '0'],
      ['2026-11-29', '5'],
      ['2026-11-30', '0'],
      ['2026-12-01', '7'],
    ]);
    expect(
      fillDays({ from: '2026-12-01T00:00:00Z', to: '2026-12-01T00:00:01Z', days: [] }),
    ).toHaveLength(1);
    // A to a few microseconds past midnight still shows the day the api booked in them.
    const late = fillDays({
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00.000500Z',
      days: [day('2026-12-02', '3')],
    });
    expect(late.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('REQ-418: a day bar is its cost over the dearest day, exact past 2^53', () => {
    expect(barPercent('5', '10')).toBe(50);
    expect(barPercent('1', '3')).toBe(33.3);
    expect(barPercent('0', '0')).toBe(0);
    expect(barPercent('9007199254740993', '18014398509481986')).toBe(50);
  });

  it('REQ-422: the hit rate is a whole percent rounded down, and 0% with no calls', () => {
    expect(hitRate(0, 0)).toBe('0%');
    expect(hitRate(2, 3)).toBe('66%');
    expect(hitRate(999, 1000)).toBe('99%');
    expect(hitRate(5, 5)).toBe('100%');
  });
});
