import { describe, expect, it } from 'vitest';
import { holdRows } from '../../../src/app/held-rows.js';

const r = (id: string) => ({ run_id: id });
const ids = (rows: readonly { run_id: string }[]) => rows.map((x) => x.run_id);

describe('holdRows (REQ-352)', () => {
  it('REQ-352: shows every row as it comes before anything is held', () => {
    const out = holdRows([r('a'), r('b')], null, new Set(['a', 'b']));
    expect(ids(out.visible)).toEqual(['a', 'b']);
    expect(out.fresh).toBe(0);
  });

  it('REQ-352: a poll never moves held rows, and new polled rows wait behind the pill', () => {
    const rows = [r('new'), r('b'), r('a')];
    const out = holdRows(rows, ['a', 'b'], new Set(['new', 'b', 'a']));
    expect(ids(out.visible)).toEqual(['a', 'b']);
    expect(out.fresh).toBe(1);
  });

  it('REQ-352: rows from load more append at once, and rows that left the list drop out', () => {
    const rows = [r('b'), r('older')];
    const out = holdRows(rows, ['a', 'b'], new Set(['b']));
    expect(ids(out.visible)).toEqual(['b', 'older']);
    expect(out.fresh).toBe(0);
  });
});
