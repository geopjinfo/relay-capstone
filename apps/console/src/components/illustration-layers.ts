/**
 * The two layers every illustration file holds and the token class each is drawn in (REQ-306).
 * Kept apart from the component so the browser test checks the very classes the console uses.
 */
export const ILLUSTRATION_LAYERS = [
  { id: 'ink', className: 'text-border-strong' },
  { id: 'accent', className: 'text-accent' },
] as const;
