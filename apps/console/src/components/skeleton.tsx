import type { JSX } from 'react';

const WIDTHS = ['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6'] as const;

/**
 * A loading placeholder (REQ-242): grey bars where content will be, and one status line for
 * assistive tech. The bars pulse only when motion is allowed.
 */
export function Skeleton(props: { label?: string; rows?: number }): JSX.Element {
  const rows = props.rows ?? 3;
  return (
    <div role="status" className="my-2 flex flex-col gap-2">
      <span className="visually-hidden">{props.label ?? 'Loading...'}</span>
      {Array.from({ length: rows }, (_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className={`block h-3 rounded-control bg-subtle animate-pulse motion-cut:animate-none ${WIDTHS[i % WIDTHS.length] ?? 'w-1/2'}`}
        />
      ))}
    </div>
  );
}
