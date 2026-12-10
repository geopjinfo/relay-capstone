import { useState } from 'react';

/** The most rows that stagger in (ADR-0013); the rest of a page shows at once. */
export const ENTRANCE_MAX = 16;

const NONE: ReadonlySet<string> = new Set();

const sameRows = (a: ReadonlySet<string>, ids: readonly string[]): boolean =>
  a.size === Math.min(ids.length, ENTRANCE_MAX) &&
  ids.slice(0, ENTRANCE_MAX).every((id) => a.has(id));

/**
 * The rows of a list's first load that stagger in, by id (ADR-0013): the first 16 the page shows
 * after it opens. Once the top of the list changes (a filter, a sort, new rows shown) nothing
 * staggers again on this page, so a re-render never replays the entrance. Load more appends
 * below and leaves the top as it was. The `row-enter` class does the moving, under motion-cut.
 */
export function useRowEntrance(ids: readonly string[]): ReadonlySet<string> {
  const [entering, setEntering] = useState<ReadonlySet<string> | null>(null);
  if (entering === null) {
    if (ids.length > 0) setEntering(new Set(ids.slice(0, ENTRANCE_MAX)));
    return NONE;
  }
  if (entering.size > 0 && !sameRows(entering, ids)) {
    setEntering(NONE);
    return NONE;
  }
  return entering;
}
