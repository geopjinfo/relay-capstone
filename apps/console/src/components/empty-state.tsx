import type { JSX, ReactNode } from 'react';
import { EmptyArt } from './empty-art.js';

/**
 * What a list shows when it has nothing yet (REQ-242): a mono caption on the brand's dotted
 * grid, a sentence on what will appear and why, and at most one action.
 */
export function EmptyState(props: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  /** A caption for the preview's empty drawing, shown over the title; pages, not table rows. */
  art?: string;
  /** An in-panel line (D-2608): no box, grid or art, for a list inside a Panel. */
  compact?: boolean;
}): JSX.Element {
  const compact = props.compact === true;
  return (
    <section
      aria-label={props.title}
      className={
        compact
          ? 'px-3 py-4 text-center'
          : 'my-4 rounded-control border border-border bg-surface dot-grid px-4 py-8 text-center'
      }
    >
      {!compact && props.art !== undefined && <EmptyArt caption={props.art} />}
      <p className="label-caps text-fg-muted">{props.title}</p>
      {props.children !== undefined && (
        <div className="mx-auto max-w-prose text-fg-muted">{props.children}</div>
      )}
      {props.action !== undefined && <div className="mt-3">{props.action}</div>}
    </section>
  );
}
