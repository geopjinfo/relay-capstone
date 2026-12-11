import { type JSX, type ReactNode } from 'react';
import type { EvalRun } from '@relay/contract';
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
  if (rate === 0 || rate === 1) return `${String(rate * 100)}%`;
  const tenths = Math.floor(rate * 1000);
  return tenths === 0 ? '<0.1%' : `${(tenths / 10).toFixed(1)}%`;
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

export function Table(props: {
  caption: string;
  headers: readonly string[];
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="min-w-0 overflow-x-auto">
      <table role="table" className="w-full">
        {/* The panel's title says it on screen; the caption names the table for assistive tech. */}
        <caption className="visually-hidden">{props.caption}</caption>
        <thead role="rowgroup">
          <tr role="row">
            {props.headers.map((h) => (
              <th key={h} role="columnheader" scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">{props.children}</tbody>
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
