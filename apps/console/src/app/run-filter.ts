import type { RunStatus, RunSummary } from '@relay/contract';

/*
 * The runs list's filters as they sit in the URL (REQ-246): `#/runs?status=failed,cancelled&
 * trigger=webhook&range=24h&q=run_7&sort=longest`. Values the console doesn't know are dropped,
 * so a hand-edited link shows every run rather than an error. Kept free of runtime imports from
 * the contract package, which would bring zod into the first load; a type test holds the lists
 * to the contract's.
 */

export const RUN_STATUS_FILTERS = [
  'queued',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
] as const satisfies readonly RunStatus[];

export const RUN_TRIGGER_FILTERS = [
  'manual',
  'webhook',
  'schedule',
  'on_failure',
  'call_workflow',
] as const satisfies readonly RunSummary['trigger_type'][];
export type RunTrigger = (typeof RUN_TRIGGER_FILTERS)[number];

/** Created-time windows, newest edge always now. Labels read "Created in the last …". */
export const TIME_RANGES = {
  '1h': { ms: 3_600_000, label: 'Last hour' },
  '24h': { ms: 86_400_000, label: 'Last 24 hours' },
  '7d': { ms: 7 * 86_400_000, label: 'Last 7 days' },
  '30d': { ms: 30 * 86_400_000, label: 'Last 30 days' },
} as const;
export type TimeRange = keyof typeof TIME_RANGES;

/** Newest first is the api's order; longest sorts the loaded rows by duration. */
export const RUN_SORTS = ['newest', 'longest'] as const;
export type RunSort = (typeof RUN_SORTS)[number];

/** The api's `idPrefix` rule (REQ-225). */
export const ID_PREFIX = /^[A-Za-z0-9_-]{1,64}$/;

export interface RunFilter {
  workflowId: string | null;
  status: readonly RunStatus[];
  trigger: RunTrigger | null;
  range: TimeRange | null;
  idPrefix: string | null;
  sort: RunSort;
  /** Only running runs with a step waiting to retry (REQ-369); the api reads it in production. */
  retrying: boolean;
  /** Only finished runs that took a minute or more (REQ-227); production only, like retrying. */
  slow: boolean;
}

/** What "Slower than 1 min" asks the api for (D-2359). */
export const SLOW_RUN_MS = 60_000;

/** The URL's search keys for the runs list, each a string or absent. */
export interface RunsSearchText {
  workflowId?: string | undefined;
  status?: string | undefined;
  trigger?: string | undefined;
  range?: string | undefined;
  q?: string | undefined;
  sort?: string | undefined;
  retrying?: string | undefined;
  slow?: string | undefined;
}

function oneOf<T extends string>(list: readonly T[], value: string | undefined): T | null {
  return list.find((v) => v === value) ?? null;
}

const TIME_RANGE_KEYS = ['1h', '24h', '7d', '30d'] as const satisfies readonly TimeRange[];

/** A range key, or null for "any time" and anything unknown. */
export function toTimeRange(value: string | undefined): TimeRange | null {
  return oneOf(TIME_RANGE_KEYS, value);
}

/** A sort, newest first for anything unknown. */
export function toRunSort(value: string | undefined): RunSort {
  return oneOf(RUN_SORTS, value) ?? 'newest';
}

export function parseRunFilter(search: RunsSearchText): RunFilter {
  const status = RUN_STATUS_FILTERS.filter((s) => (search.status ?? '').split(',').includes(s));
  const q = search.q ?? '';
  return {
    workflowId: search.workflowId ?? null,
    status,
    trigger: oneOf(RUN_TRIGGER_FILTERS, search.trigger),
    // The duration filter has no index of its own, so the slow view always gets a window, even
    // from a hand-written link (D-2360).
    range: toTimeRange(search.range) ?? (search.slow === '1' ? '24h' : null),
    idPrefix: ID_PREFIX.test(q) ? q : null,
    sort: toRunSort(search.sort),
    retrying: search.retrying === '1',
    slow: search.slow === '1',
  };
}

/** The filter back as URL search keys; defaults are left out so links stay short. */
export function runFilterSearch(filter: RunFilter): RunsSearchText {
  return {
    workflowId: filter.workflowId ?? undefined,
    // In the facet's order, so one filter set has one URL whatever order it was ticked in.
    status:
      filter.status.length === 0
        ? undefined
        : RUN_STATUS_FILTERS.filter((s) => filter.status.includes(s)).join(','),
    trigger: filter.trigger ?? undefined,
    range: filter.range ?? undefined,
    q: filter.idPrefix ?? undefined,
    sort: filter.sort === 'newest' ? undefined : filter.sort,
    retrying: filter.retrying ? '1' : undefined,
    slow: filter.slow ? '1' : undefined,
  };
}

/** True when anything narrows the list beyond the workflow. */
export function isFiltered(filter: RunFilter): boolean {
  return (
    filter.status.length > 0 ||
    filter.trigger !== null ||
    filter.range !== null ||
    filter.idPrefix !== null ||
    filter.retrying ||
    filter.slow
  );
}

/** The window's start as the api's bound format: UTC with milliseconds. */
export function rangeStart(range: TimeRange, now: number): string {
  return new Date(now - TIME_RANGES[range].ms).toISOString();
}
