/**
 * The template showcase's team filter (REQ-395). The cards are all in the HTML, so with
 * JavaScript off every one shows; this only hides the others and says how many are left.
 */
/** Long enough for a screen reader to see the live line empty before it is refilled. */
const REFILL_MS = 150;

export function mountTemplateFilter(root: HTMLElement): () => void {
  const group = root.querySelector<HTMLElement>('.template-filter');
  const status = root.querySelector<HTMLElement>('.template-status');
  if (group === null || status === null) return () => undefined;
  const buttons = [...group.querySelectorAll<HTMLButtonElement>('button[data-team]')];
  const cards = [...root.querySelectorAll<HTMLElement>('.template-card')];
  const listeners = new AbortController();
  let refill: ReturnType<typeof setTimeout> | undefined;

  const show = (team: string, label: string): void => {
    let shown = 0;
    for (const card of cards) {
      card.hidden = team !== '' && card.dataset['team'] !== team;
      if (!card.hidden) shown += 1;
    }
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset['team'] === team));
    const noun = shown === 1 ? 'template' : 'templates';
    const text =
      team === ''
        ? `Showing all ${String(shown)} ${noun}.`
        : `Showing ${String(shown)} ${noun} for ${label}.`;
    clearTimeout(refill);
    if (status.textContent !== text) {
      status.textContent = text;
      return;
    }
    // Screen readers skip a live line set to what it already says, so empty it and refill.
    status.textContent = '';
    refill = setTimeout(() => {
      status.textContent = text;
    }, REFILL_MS);
  };

  for (const b of buttons) {
    b.addEventListener(
      'click',
      () => {
        show(b.dataset['team'] ?? '', b.textContent.replace(/\s*\(\d+\)$/, ''));
      },
      { signal: listeners.signal },
    );
  }
  group.hidden = false;
  status.hidden = false;
  return () => {
    listeners.abort();
    clearTimeout(refill);
  };
}
