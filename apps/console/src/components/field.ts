/**
 * Class lists for form fields outside the settings forms (REQ-795, D-2602). A builder or
 * dialog input fills its column; a filter label stacks its caption over the control.
 */
export const FIELD_INPUT = 'w-full rounded-control border px-2 py-1';

export const FILTER_LABEL = 'grid gap-1 label-caps text-fg-muted';

/** A field that takes code or ids: mono at the small size. Add `w-full` where it fills a column. */
export const FIELD_CODE = 'rounded-control border px-2 py-1 font-mono text-xs';

/** A free-text box, such as a comment. */
export const FIELD_TEXTAREA =
  'w-full rounded-control border border-border-strong bg-surface p-2 text-sm';
