import type { JSX, ReactNode } from 'react';

/**
 * What a list shows when it has nothing yet (REQ-242): a mono caption on the brand's dotted
 * grid, a sentence on what will appear and why, and at most one action.
 */
export function EmptyState(props: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}): JSX.Element {
  return (
    <section
      aria-label={props.title}
      className="my-4 rounded-control border border-border bg-surface bg-[radial-gradient(var(--border)_1px,transparent_1px)] bg-size-[16px_16px] px-4 py-8 text-center"
    >
      <p className="font-mono text-[11px] leading-4 tracking-[0.06em] text-fg-muted uppercase">
        {props.title}
      </p>
      {props.children !== undefined && (
        <div className="mx-auto max-w-prose text-fg-muted">{props.children}</div>
      )}
      {props.action !== undefined && <div className="mt-3">{props.action}</div>}
    </section>
  );
}
