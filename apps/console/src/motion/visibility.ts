/**
 * Pauses every running animation while the tab is hidden and resumes the same ones when it
 * shows again (REQ-356). Browsers throttle hidden tabs but keep CSS and Web Animations ticking;
 * the running indicator and the skeleton pulse would otherwise keep a background tab busy.
 * Only animations this paused are resumed, so one a caller paused itself stays paused.
 */
export function pauseWhileHidden(doc: Document = document): () => void {
  if (typeof doc.getAnimations !== 'function') return () => undefined;
  let paused: Animation[] = [];
  const sync = (): void => {
    if (doc.visibilityState === 'hidden') {
      paused = doc.getAnimations().filter((a) => a.playState === 'running');
      for (const a of paused) a.pause();
    } else {
      for (const a of paused) if (a.playState === 'paused') a.play();
      paused = [];
    }
  };
  doc.addEventListener('visibilitychange', sync);
  return () => {
    doc.removeEventListener('visibilitychange', sync);
  };
}
