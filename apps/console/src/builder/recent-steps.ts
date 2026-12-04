const KEY = 'relay.builder.recent-steps';
const MAX = 5;

/**
 * The step types last picked in this browser, newest first (REQ-513). They hold only catalog
 * type names, so localStorage is a fine home; anything malformed reads as none.
 */
export function readRecent(): string[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    const items: readonly unknown[] = raw;
    const types: string[] = [];
    for (const t of items) {
      if (typeof t === 'string' && t !== '' && !types.includes(t)) types.push(t);
      if (types.length === MAX) break;
    }
    return types;
  } catch {
    return [];
  }
}

/** Moves `type` to the front and returns the new list; a blocked storage keeps it for the caller. */
export function rememberStep(type: string): string[] {
  const next = [type, ...readRecent().filter((t) => t !== type)].slice(0, MAX);
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Full or blocked storage: the picker still shows the list for this page.
  }
  return next;
}
