/**
 * Marks a sign-in that just happened in this tab, so the shell can ask people in more than one
 * org which one to open (REQ-731). A password sign-in stays on the page, so memory is enough and
 * nothing is stored; a provider sign-in leaves the page and comes back, so it is held in
 * sessionStorage (per tab) until the shell reads it.
 */
const KEY = 'relay.fresh-sign-in';
let freshHere = false;

export function markFreshSignIn(leavingThePage = false): void {
  freshHere = true;
  if (leavingThePage) window.sessionStorage.setItem(KEY, '1');
}

/** A pure read, so a render can call it twice (StrictMode) and get the same answer. */
export function isFreshSignIn(): boolean {
  return freshHere || window.sessionStorage.getItem(KEY) === '1';
}

/** Spends the mark once the shell has asked, so a reload doesn't ask again. */
export function clearFreshSignIn(): void {
  freshHere = false;
  window.sessionStorage.removeItem(KEY);
}
