// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ENTRANCE_MAX, useRowEntrance } from '../../../src/motion/use-row-entrance.js';

const ids = (n: number, from = 0): string[] =>
  Array.from({ length: n }, (_, i) => `run_${String(from + i)}`);

describe('row entrance (ADR-0013)', () => {
  it('REQ-352: only the first load staggers, at most 16 rows', () => {
    const none: string[] = [];
    const view = renderHook(({ rows }) => useRowEntrance(rows), {
      initialProps: { rows: none },
    });
    expect(view.result.current.size).toBe(0);
    view.rerender({ rows: ids(40) });
    expect(ENTRANCE_MAX).toBe(16);
    expect([...view.result.current]).toEqual(ids(16));
  });

  it('REQ-352: a poll with the same rows keeps them, Load more adds none, and a filter or new rows on top end it for good', () => {
    const view = renderHook(({ rows }) => useRowEntrance(rows), {
      initialProps: { rows: ids(20) },
    });
    view.rerender({ rows: ids(20) });
    expect(view.result.current.size).toBe(16);
    view.rerender({ rows: ids(40) });
    expect([...view.result.current]).toEqual(ids(16));
    // A filter, a sort or new runs shown on top: the top of the list moved.
    view.rerender({ rows: ids(10, 100) });
    expect(view.result.current.size).toBe(0);
    view.rerender({ rows: ids(20) });
    expect(view.result.current.size).toBe(0);
  });
});
