import type { JSX } from 'react';

const WIDTHS = ['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6', 'w-2/5'] as const;

/**
 * A list's first load in the shape of its table (D-2278): the real column heads over pulsing
 * bars, so the page doesn't jump when rows arrive. Announced once as "Loading..." like
 * `Loading`; the table itself is hidden from assistive tech. A phone keeps the first two columns,
 * as the card layout shows little more per row.
 */
export function TableSkeleton(props: {
  columns: readonly string[];
  rows?: number;
  label?: string;
}): JSX.Element {
  const rows = props.rows ?? 6;
  const narrow = (i: number): string => (i >= 2 ? 'max-md:hidden' : '');
  return (
    <div role="status" data-table-skeleton="" className="my-2">
      <span className="visually-hidden">{props.label ?? 'Loading...'}</span>
      <table aria-hidden="true" className="w-full">
        <thead>
          <tr>
            {props.columns.map((c, i) => (
              <th key={c} className={narrow(i)}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: rows }, (_, r) => (
            <tr key={r}>
              {props.columns.map((c, i) => (
                <td key={c} className={narrow(i)}>
                  <span
                    className={`block h-3 rounded-control bg-subtle animate-pulse motion-cut:animate-none ${WIDTHS[(r + i) % WIDTHS.length] ?? 'w-1/2'}`}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
