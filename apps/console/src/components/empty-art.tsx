import type { JSX } from 'react';

/**
 * The app preview's empty drawing: two steps joined by a dashed line, the accent one waiting,
 * and a branch out to a mono caption. Decorative: the words beside it say what it means. The
 * lines are CSS masks (`.empty-art`), so only the caption is markup.
 */
export function EmptyArt(props: {
  /** Up to 22 characters fit beside the branch. */
  caption: string;
}): JSX.Element {
  return (
    <span aria-hidden="true" data-empty-art="" className="empty-art">
      <span className="absolute top-[80%] left-[62.5%] font-mono text-2xs font-medium whitespace-nowrap text-fg-subtle">
        {props.caption}
      </span>
    </span>
  );
}
