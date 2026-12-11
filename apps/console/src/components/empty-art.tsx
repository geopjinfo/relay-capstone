import type { JSX } from 'react';

/**
 * The app preview's empty drawing: two steps joined by a dashed line, the accent one waiting,
 * and a branch out to a mono caption. Decorative: the words beside it say what it means.
 */
export function EmptyArt(props: {
  /** Up to 22 characters fit beside the branch; longer captions are cut. */
  caption: string;
}): JSX.Element {
  return (
    <svg
      viewBox="0 0 280 110"
      width="280"
      height="110"
      aria-hidden="true"
      focusable="false"
      data-empty-art=""
      className="mx-auto block h-auto max-w-full"
    >
      <rect x="20" y="40" width="60" height="30" className="fill-surface stroke-border-strong" />
      <rect x="200" y="40" width="60" height="30" className="fill-surface stroke-accent" />
      <path d="M80 55H200" strokeDasharray="4 4" className="stroke-border-strong" />
      <path d="M140 55V92H170" fill="none" className="stroke-fg-subtle" />
      <text x="174" y="96" className="fill-fg-subtle font-mono text-[10px] font-medium">
        {props.caption.slice(0, 22)}
      </text>
    </svg>
  );
}
