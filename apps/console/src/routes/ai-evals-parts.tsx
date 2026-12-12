import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import type { EvalRun, EvalRunList } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { STATUS_ICONS } from '../components/status-chip.js';
import { ICON } from '../components/icons.js';

// Labels, chips and the table frame that the suite list and the run view on `#/ai/evals` share.

/**
 * What a run calls: its route and pinned version (REQ-500 part three), else its model. A route
 * with no version yet is pinned by its first answer.
 */
export function runTarget(
  r: Pick<EvalRun, 'model' | 'route' | 'route_version'>,
  fallback: string,
): string {
  if (r.route === null) return r.model ?? fallback;
  return r.route_version === null
    ? `route ${r.route}`
    : `route ${r.route} v${String(r.route_version)}`;
}

/** The address of a suite, or of one of its runs. */
export function evalsHref(suite?: string, run?: string): string {
  const query = new URLSearchParams();
  if (suite !== undefined) query.set('suite', suite);
  if (run !== undefined) query.set('run', run);
  return query.size === 0 ? '#/ai/evals' : `#/ai/evals?${query.toString()}`;
}

export const count = (n: number): string => n.toLocaleString('en-US');

/**
 * A share with one decimal, rounded down so one failure in thousands never reads as 100%;
 * whole at the ends, and a dash before any case is done.
 */
export function percent(rate: number | null): string {
  if (rate === null) return '–';
  const tenths = displayedTenths(rate);
  if (tenths === 0) return rate === 0 ? '0%' : '<0.1%';
  return tenths === 1000 ? '100%' : `${(tenths / 10).toFixed(1)}%`;
}

/** A rate in tenths of a percent exactly as `percent` shows it (a whole number). */
export function displayedTenths(rate: number): number {
  // Rounded to a millionth first, so 0.7999999999999999 floors to 800, not 799.
  const tenths = Math.floor(Math.round(rate * 1e6) / 1e3);
  // That rounding must not lift a near pass to 100%.
  return rate < 1 ? Math.min(tenths, 999) : tenths;
}

export const STATE_LABEL: Record<EvalRun['state'], string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** A run's state as the run chips draw it: the status colours and icon, with the words here. */
export function RunState(props: { state: EvalRun['state'] }): JSX.Element {
  const Icon = STATUS_ICONS[props.state];
  return (
    <span
      className="status-badge inline-flex items-center gap-1"
      data-status={props.state}
      data-labelled=""
    >
      {Icon !== undefined && <Icon {...ICON} />}
      {STATE_LABEL[props.state]}
    </span>
  );
}

export const OUTCOME_LABEL = { pass: 'Pass', fail: 'Fail', error: 'Error' } as const;

type PagedRuns = Pick<
  UseInfiniteQueryResult<EvalRunList>,
  'data' | 'hasNextPage' | 'isFetchingNextPage' | 'isFetchNextPageError' | 'error' | 'fetchNextPage'
>;

/**
 * Loads the next page of `runs`. When the load that ends paging lands, the button that had focus
 * is gone, so focus moves to `target(loadedBefore)` (given the number of runs shown before it)
 * rather than dropping to the page body.
 */
export function useLoadOlderRuns(
  runs: PagedRuns,
  target: (loadedBefore: number) => HTMLElement | null,
): () => void {
  const pending = useRef<number | null>(null);
  useEffect(() => {
    if (pending.current === null || runs.hasNextPage) return;
    const before = pending.current;
    pending.current = null;
    const active = document.activeElement;
    // Only rescue focus that was dropped; one moved elsewhere meanwhile stays put.
    if (active === null || active === document.body || !active.isConnected) target(before)?.focus();
  });
  return () => {
    pending.current = runs.data?.runs.length ?? 0;
    void runs.fetchNextPage().then((page) => {
      if (page.isError || page.hasNextPage) pending.current = null;
    });
  };
}

/**
 * "Load older runs" for a paged run list: busy while loading, its read error inline with Try
 * again. Where the same list shows twice, the second placement passes `quiet`, so its error is a
 * plain note and the page has one alert for it.
 */
export function LoadOlderRuns(props: {
  runs: PagedRuns;
  load: () => void;
  quiet?: boolean;
}): JSX.Element | null {
  const { runs, load } = props;
  if (!runs.hasNextPage) return null;
  return (
    <>
      {runs.isFetchNextPageError &&
        (props.quiet === true ? (
          <p className="m-0 text-sm text-fg-muted">Older runs couldn’t be read.</p>
        ) : (
          <ErrorBanner error={runs.error} {...retryUnlessRefused(runs.error, load)} />
        ))}
      <Button
        variant="secondary"
        className="w-fit"
        disabled={runs.isFetchingNextPage}
        aria-busy={runs.isFetchingNextPage}
        onClick={load}
      >
        {runs.isFetchingNextPage ? 'Loading older runs…' : 'Load older runs'}
      </Button>
    </>
  );
}

/**
 * The error banner's "Try again" for a failed read, unless the api refused it with a 4xx that
 * asking again can't change (408 and 429 can).
 */
export function retryUnlessRefused(error: unknown, retry: () => void): { onRetry?: () => void } {
  const status = error instanceof ApiError ? error.status : null;
  const refused =
    status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
  return refused ? {} : { onRetry: retry };
}

/** A row and its cells as a labelled card on a narrow screen, as the AI usage page's tables. */
export const CARD_ROW =
  'max-md:block max-md:rounded-control max-md:border max-md:border-border max-md:p-2';
export const CARD_CELL =
  'max-md:flex max-md:gap-2 max-md:border-0 max-md:py-0.5 max-md:before:w-24 ' +
  'max-md:before:shrink-0 max-md:before:text-fg-muted max-md:before:content-[attr(data-label)]';

/** With `cards`, each row is a card below `md`; its rows use CARD_ROW and cells CARD_CELL. */
export function Table(props: {
  caption: string;
  headers: readonly string[];
  children: ReactNode;
  cards?: boolean;
}): JSX.Element {
  const cards = props.cards === true;
  return (
    <div className="min-w-0 overflow-x-auto">
      <table role="table" className={cards ? 'w-full max-md:block' : 'w-full'}>
        {/* The panel's title says it on screen; the caption names the table for assistive tech. */}
        <caption className="visually-hidden">{props.caption}</caption>
        <thead role="rowgroup" className={cards ? 'max-md:sr-only' : undefined}>
          <tr role="row">
            {props.headers.map((h) => (
              <th key={h} role="columnheader" scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody
          role="rowgroup"
          className={cards ? 'max-md:grid max-md:gap-2 max-md:p-3' : undefined}
        >
          {props.children}
        </tbody>
      </table>
    </div>
  );
}

/** The pass rate as a bar, green from 95% and amber below, as the preview's suite rows. */
export function PassBar(props: { rate: number | null }): JSX.Element | null {
  if (props.rate === null) return null;
  const width = Math.max(0, Math.min(100, props.rate * 100));
  return (
    <svg
      aria-hidden="true"
      className="mt-1.5 block h-1.5 w-full"
      viewBox="0 0 100 2"
      preserveAspectRatio="none"
    >
      <rect width="100" height="2" className="fill-subtle" />
      <rect
        width={width}
        height="2"
        className={props.rate >= 0.95 ? 'fill-success-solid' : 'fill-warning-solid'}
      />
    </svg>
  );
}
