/**
 * Pauses motion while the tab is hidden (REQ-356). Browsers throttle hidden tabs but keep CSS
 * and Web Animations ticking; the running indicator and the skeleton pulse would otherwise keep
 * a background tab busy.
 *
 * On hide: every running animation is paused, and `data-visibility="hidden"` on `<html>` makes a
 * CSS rule hold any CSS animation that starts later (the wrappers in this folder start nothing
 * while hidden). On show: the attribute goes and the animations this paused resume. An
 * animation paused by its caller before the tab was hidden stays paused.
 */
export function pauseWhileHidden(doc: Document = document): () => void {
  if (typeof doc.getAnimations !== 'function') return () => undefined;
  const root = doc.documentElement;
  let paused: Animation[] | null = null;
  const hide = (): void => {
    if (paused !== null) return;
    root.dataset.visibility = 'hidden';
    paused = doc.getAnimations().filter((a) => a.playState === 'running');
    for (const a of paused) a.pause();
  };
  const show = (): void => {
    if (paused === null) return;
    delete root.dataset.visibility;
    for (const a of paused) if (a.playState === 'paused') a.play();
    paused = null;
  };
  const sync = (): void => {
    if (doc.visibilityState === 'hidden') hide();
    else show();
  };
  doc.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    doc.removeEventListener('visibilitychange', sync);
    show();
  };
}

/** The wrappers start nothing in a hidden tab: nobody would see it. */
export const tabHidden = (): boolean =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';
