/**
 * Whether motion should be cut (ADR-0005 rule 6). The in-app setting on `<html data-motion>`
 * (REQ-348) wins: "reduced" cuts it and "full" keeps it whatever the system says. Otherwise
 * ("system" or unset) the operating system's preference decides.
 */
export function prefersReducedMotion(): boolean {
  const setting = document.documentElement.dataset.motion;
  if (setting === 'reduced') return true;
  if (setting === 'full') return false;
  // Without matchMedia (jsdom, old embeds) there's no way to ask, so motion stays cut.
  if (typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
