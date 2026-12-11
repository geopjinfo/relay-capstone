import type { JSX, ReactNode, Ref } from 'react';

/**
 * A titled panel, as the app preview frames each block of a page (D-2283): a hairline box on
 * the surface with a 48 px header bar (the h2 and any actions) over its body. `flush` drops the
 * body padding for lists whose rows carry their own, so row hairlines run edge to edge.
 */
export function Panel({
  titleId,
  title,
  titleRef,
  actions,
  flush,
  ariaLabel,
  children,
}: {
  titleId: string;
  title: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
  /** Beside the title, at the bar's far end: a count, a link or a control. */
  actions?: ReactNode;
  flush?: boolean;
  /** Names the region instead of the title, where the title alone would be ambiguous. */
  ariaLabel?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <section
      data-panel=""
      aria-labelledby={ariaLabel === undefined ? titleId : undefined}
      aria-label={ariaLabel}
      className="min-w-0 rounded-control border border-border bg-surface"
    >
      <div className="flex min-h-12 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border px-4 py-2.5">
        <h2
          id={titleId}
          ref={titleRef}
          tabIndex={-1}
          className="m-0 min-w-0 flex-1 text-sm font-semibold"
        >
          {title}
        </h2>
        {actions}
      </div>
      <div className={flush === true ? 'grid' : 'grid gap-3 p-4'}>{children}</div>
    </section>
  );
}

/** A list inside a flush panel: one row per item, hairlines between (the preview's `.li`). */
export const PANEL_LIST = 'm-0 list-none divide-y divide-border p-0';
/** A row of `PANEL_LIST`. */
export const PANEL_ROW = 'px-4 py-3 hover:bg-bg';
/** Text or a link in a flush panel, outside a list. */
export const PANEL_PAD = 'px-4 py-3';
