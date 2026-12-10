/*
 * The overview's time ranges (REQ-248). Each is a whole number of UTC buckets ending with the
 * current one, so the chart always has the same columns: 24 hours, 7 days or 30 days. The
 * window starts at the first bucket's start, which is what `GET /stats` buckets by (D-309),
 * and ends now. Kept free of runtime imports from the contract package, as the run filter is.
 */

export const OVERVIEW_RANGES = {
  // `short` names the range where a tile has one line for it ("vs prior 24h").
  '24h': { label: '24 hours', short: '24h', bucket: 'hour', count: 24 },
  '7d': { label: '7 days', short: '7d', bucket: 'day', count: 7 },
  '30d': { label: '30 days', short: '30d', bucket: 'day', count: 30 },
} as const;
export type OverviewRange = keyof typeof OVERVIEW_RANGES;
export type Bucket = (typeof OVERVIEW_RANGES)[OverviewRange]['bucket'];

export const OVERVIEW_RANGE_KEYS = ['24h', '7d', '30d'] as const satisfies readonly OverviewRange[];

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export function bucketMs(bucket: Bucket): number {
  return bucket === 'hour' ? HOUR_MS : DAY_MS;
}

/** A range key from the URL, 24 hours for anything missing or unknown. */
export function toOverviewRange(value: string | undefined): OverviewRange {
  return OVERVIEW_RANGE_KEYS.find((k) => k === value) ?? '24h';
}

/** The URL's search for a range; the default is left out so the home link stays `#/`. */
export function overviewSearch(range: OverviewRange): { range?: string | undefined } {
  return { range: range === '24h' ? undefined : range };
}

/** The start of the UTC bucket holding `ms`. Hours and days divide the epoch evenly in UTC. */
export function bucketStart(ms: number, bucket: Bucket): number {
  const size = bucketMs(bucket);
  return Math.floor(ms / size) * size;
}

/** The window for a range at `now`: the first bucket's start, as the api's bound format. */
export function overviewFrom(range: OverviewRange, now: number): string {
  const { bucket, count } = OVERVIEW_RANGES[range];
  return new Date(bucketStart(now, bucket) - (count - 1) * bucketMs(bucket)).toISOString();
}

/** The window just before the range's, the same length, for the tiles' change (D-2285). */
export function previousWindow(range: OverviewRange, now: number): { from: string; to: string } {
  const { bucket, count } = OVERVIEW_RANGES[range];
  const to = Date.parse(overviewFrom(range, now));
  return {
    from: new Date(to - count * bucketMs(bucket)).toISOString(),
    to: new Date(to).toISOString(),
  };
}

export interface StatusCounts {
  queued: number;
  running: number;
  waiting_approval: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

export interface Column {
  /** The bucket's start, epoch milliseconds. */
  start: number;
  by_status: StatusCounts;
  total: number;
}

const ZERO: StatusCounts = {
  queued: 0,
  running: 0,
  waiting_approval: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
};

export function totalOf(counts: StatusCounts): number {
  return (
    counts.queued +
    counts.running +
    counts.waiting_approval +
    counts.succeeded +
    counts.failed +
    counts.cancelled
  );
}

/**
 * One column per bucket from `from` up to the bucket holding `now`, oldest first. The api
 * leaves empty buckets out (D-309), so they are filled with zeros here; a bucket the api sends
 * outside that span is dropped rather than drawn off the axis.
 */
export function fillColumns(
  series: readonly { start: string; by_status: StatusCounts }[],
  from: string,
  now: number,
  bucket: Bucket,
): Column[] {
  const size = bucketMs(bucket);
  const first = bucketStart(Date.parse(from), bucket);
  const last = bucketStart(now, bucket);
  const byStart = new Map(series.map((s) => [bucketStart(Date.parse(s.start), bucket), s]));
  const columns: Column[] = [];
  for (let start = first; start <= last; start += size) {
    const counts = byStart.get(start)?.by_status ?? ZERO;
    columns.push({ start, by_status: { ...counts }, total: totalOf(counts) });
  }
  return columns;
}

/**
 * The y-axis top: the smallest 1, 2 or 5 times a power of ten at or above the tallest column,
 * so the gridlines fall on round numbers. An empty chart still gets an axis of 1.
 */
export function niceMax(value: number): number {
  if (value <= 1) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 5, 10]) {
    if (step * power >= value) return step * power;
  }
  return 10 * power;
}
