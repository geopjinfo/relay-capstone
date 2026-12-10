import { Tabs } from '@base-ui/react/tabs';
import type { JSX } from 'react';

/** A tab: muted until active; the sliding indicator below draws its underline (D-2280). */
export const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted data-[active]:text-fg';

/** A tab list's frame; `relative` so the indicator can sit on the active tab's bottom edge. */
export const TAB_LIST = 'relative flex gap-1 border-b border-border';

/**
 * The active tab's underline, one element that slides between tabs (D-2280): Base UI measures
 * the active tab into CSS variables and the indicator's classes move it there; `.tab-indicator`
 * eases the move.
 */
export function TabIndicator(): JSX.Element {
  return (
    <Tabs.Indicator
      data-tab-indicator=""
      className="tab-indicator absolute top-0 left-0 h-0.5 w-(--active-tab-width) translate-x-(--active-tab-left) translate-y-[calc(var(--active-tab-top)+var(--active-tab-height)-2px)] bg-accent"
    />
  );
}
