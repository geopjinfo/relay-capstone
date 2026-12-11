import { RUN_STATUSES, RUN_TRIGGER_TYPES } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import {
  isFiltered,
  parseRunFilter,
  rangeStart,
  RUN_STATUS_FILTERS,
  RUN_TRIGGER_FILTERS,
  runFilterSearch,
} from '../../../src/app/run-filter.js';

describe('run filter', () => {
  it('REQ-246: the console lists every status and trigger the contract has', () => {
    expect([...RUN_STATUS_FILTERS].sort()).toEqual([...RUN_STATUSES].sort());
    expect([...RUN_TRIGGER_FILTERS].sort()).toEqual([...RUN_TRIGGER_TYPES].sort());
  });

  it('REQ-246: unknown values are dropped, so a hand-edited link still lists runs', () => {
    expect(
      parseRunFilter({
        status: 'failed,nope,queued,failed',
        trigger: 'cron',
        range: '2y',
        q: 'run 1',
        sort: 'oldest',
      }),
    ).toEqual({
      workflowId: null,
      status: ['queued', 'failed'],
      trigger: null,
      range: null,
      idPrefix: null,
      sort: 'newest',
      retrying: false,
      slow: false,
    });
  });

  it('REQ-246: a filter goes back into the URL without its defaults', () => {
    const filter = parseRunFilter({ workflowId: 'wf_a', status: 'failed', range: '7d', q: 'run_' });
    expect(runFilterSearch(filter)).toEqual({
      workflowId: 'wf_a',
      status: 'failed',
      trigger: undefined,
      range: '7d',
      q: 'run_',
      sort: undefined,
    });
    expect(isFiltered(filter)).toBe(true);
    expect(isFiltered(parseRunFilter({ workflowId: 'wf_a', sort: 'longest' }))).toBe(false);
  });

  it('REQ-246: a range starts that long before now, in the api’s UTC format', () => {
    const now = Date.parse('2026-11-30T12:00:00.000Z');
    expect(rangeStart('1h', now)).toBe('2026-11-30T11:00:00.000Z');
    expect(rangeStart('30d', now)).toBe('2026-10-31T12:00:00.000Z');
  });

  it('REQ-369: the retrying flag reads only as 1, goes back as 1, and counts as a filter', () => {
    expect(parseRunFilter({ retrying: '1' }).retrying).toBe(true);
    expect(parseRunFilter({ retrying: 'true' }).retrying).toBe(false);
    const filter = parseRunFilter({ retrying: '1' });
    expect(runFilterSearch(filter).retrying).toBe('1');
    expect(runFilterSearch(parseRunFilter({})).retrying).toBeUndefined();
    expect(isFiltered(filter)).toBe(true);
  });

  it('REQ-227: the slow flag reads only as 1, goes back as 1, and counts as a filter', () => {
    expect(parseRunFilter({ slow: '1' }).slow).toBe(true);
    expect(parseRunFilter({ slow: 'yes' }).slow).toBe(false);
    const filter = parseRunFilter({ slow: '1' });
    expect(runFilterSearch(filter).slow).toBe('1');
    expect(runFilterSearch(parseRunFilter({})).slow).toBeUndefined();
    expect(isFiltered(filter)).toBe(true);
    // A hand-written slow link still gets a window; an explicit range wins.
    expect(filter.range).toBe('24h');
    expect(parseRunFilter({ slow: '1', range: '7d' }).range).toBe('7d');
    expect(parseRunFilter({}).range).toBeNull();
  });
});
