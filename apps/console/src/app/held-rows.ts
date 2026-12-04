import { useState } from 'react';

interface Row {
  run_id: string;
}

/**
 * ADR-0005 rule 4 for a polled list (REQ-352): rows already on screen keep their order, rows
 * that arrive on the polled page wait to be shown, and rows from Load more join at the end.
 */
export function holdRows<R extends Row>(
  rows: readonly R[],
  held: readonly string[] | null,
  polled: ReadonlySet<string>,
): { visible: R[]; fresh: number } {
  if (held === null) return { visible: [...rows], fresh: 0 };
  const byId = new Map(rows.map((row) => [row.run_id, row]));
  const heldIds = new Set(held);
  const visible: R[] = [];
  for (const id of held) {
    const row = byId.get(id);
    if (row !== undefined) visible.push(row);
  }
  let fresh = 0;
  for (const row of rows) {
    if (heldIds.has(row.run_id)) continue;
    if (polled.has(row.run_id)) fresh += 1;
    else visible.push(row);
  }
  return { visible, fresh };
}

/** `holdRows` with its held order; a new `mode` (the sort) starts the hold again. */
export function useHeldRows<R extends Row>(
  rows: readonly R[],
  polled: readonly R[] | undefined,
  mode: string,
): { visible: R[]; fresh: number; reveal: () => void } {
  const [held, setHeld] = useState<{ mode: string; ids: readonly string[] } | null>(null);
  const current = held?.mode === mode ? held.ids : null;
  // The first rows set the order; adjusting state while rendering skips a frame of wrong order.
  if (current === null && rows.length > 0) setHeld({ mode, ids: rows.map((r) => r.run_id) });
  const { visible, fresh } = holdRows(rows, current, new Set((polled ?? []).map((r) => r.run_id)));
  return {
    visible,
    fresh,
    reveal: () => {
      setHeld({ mode, ids: rows.map((r) => r.run_id) });
    },
  };
}
