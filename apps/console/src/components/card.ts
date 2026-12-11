/**
 * Box class lists (REQ-795, D-2603). A titled block is `Panel`; these are for the rest: an
 * untitled card on the page, a menu's popup and a popover. Hairline on the page, strong edge
 * plus the popover shadow for anything that floats over it.
 */
export const CARD = 'rounded-control border border-border bg-surface p-3';

export const MENU_POPUP =
  'max-w-[calc(100vw-2rem)] rounded-control border border-border-strong bg-surface p-1 text-sm shadow-popover';

export const POPOVER =
  'rounded-control border border-border-strong bg-surface p-3 text-sm shadow-popover';
