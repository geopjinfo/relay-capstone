/**
 * Route and shared-element transitions (REQ-351, ADR-0005, D-630). The router starts a document
 * view transition when a navigation changes the page; React's `<ViewTransition>` can't, because
 * router state reaches React through `useSyncExternalStore`, which always renders synchronously.
 * Polls go through TanStack Query, never the router, so polled data never starts one (rule 4).
 * The CSS is in styles/global.css; under reduced motion it drops every animation.
 */

/** The run link the user clicked, named for the transition until the next page settles. */
let named: HTMLElement | null = null;

/** A new page only: a first load or a search or filter change doesn't animate. */
export function pageTransitionTypes(change: {
  fromLocation?: unknown;
  pathChanged: boolean;
}): string[] | false {
  return change.fromLocation !== undefined && change.pathChanged ? ['page'] : false;
}

/**
 * `defaultViewTransition`. The router asks `types` only where the browser supports view
 * transition types and otherwise animates every load, filter changes included, so without
 * them there is no route transition at all.
 */
export function pageTransition(): { types: typeof pageTransitionTypes } | false {
  const supported =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('selector(:active-view-transition-type(a))');
  return supported ? { types: pageTransitionTypes } : false;
}

/**
 * Names a clicked run link `run-id`, so the run page's heading (also `run-id`) grows out of the
 * row. Set through the CSSOM, which the CSP allows. Skipped when the page already shows a run
 * heading, since two elements can't share a name.
 */
export function nameRunLink(event: MouseEvent): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (!(link instanceof HTMLAnchorElement) || !/^#\/runs\/[^/?]+/.test(link.hash)) return;
  if (document.getElementById('run-title') !== null) return;
  clearRunLink();
  link.style.viewTransitionName = 'run-id';
  named = link;
  // If no navigation follows, the name must not linger into a later one. A run page that takes
  // longer than this to load (a slow chunk) just skips the morph and still fades.
  setTimeout(() => {
    if (named === link) clearRunLink();
  }, 1000);
}

/** Drops the name once the page has changed, so a link left on screen doesn't keep it. */
export function clearRunLink(): void {
  named?.style.removeProperty('view-transition-name');
  named = null;
}

/**
 * A navigation that starts while the last one is still animating skips the older transition,
 * which rejects its `ready` promise with an AbortError nobody awaits. That skip is expected;
 * any other rejection (a duplicate name, a failed update) still surfaces, once.
 */
export function handleSkip(transition: Pick<ViewTransition, 'ready' | 'finished'>): void {
  const rethrowUnlessSkipped = (error: unknown): void => {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    throw error;
  };
  transition.ready.catch(rethrowUnlessSkipped);
  // A failed update rejects `finished` with the same error the router already gets from
  // `updateCallbackDone`, and `ready` reports it once more; one report is enough.
  transition.finished.catch(() => undefined);
}

/** Applies `handleSkip` to every view transition the page starts, until the returned undo. */
export function handleSkippedTransitions(): () => void {
  if (typeof document.startViewTransition !== 'function') return () => undefined;
  const start = document.startViewTransition.bind(document);
  document.startViewTransition = (arg?: Parameters<Document['startViewTransition']>[0]) => {
    const transition = start(arg);
    handleSkip(transition);
    return transition;
  };
  return () => {
    document.startViewTransition = start;
  };
}
