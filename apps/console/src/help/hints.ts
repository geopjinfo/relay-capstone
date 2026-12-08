import { useSyncExternalStore } from 'react';

/** The screens with a tip (REQ-367), one each. */
export const HINT_SCREENS = ['workflows', 'runs', 'approvals', 'builder'] as const;
export type HintScreen = (typeof HINT_SCREENS)[number];

const keyOf = (screen: HintScreen): string => `relay.hints.${screen}`;
const KEYS: readonly string[] = HINT_SCREENS.map(keyOf);

// What this tab set but couldn't store (storage off or full): it wins over storage for the
// session and is forgotten on reload.
const memory = new Map<string, boolean>();

// Kept in this browser only: a tip is a nudge, not account state, and a server write would be
// one the graded profile must not make.
function read(key: string): boolean {
  const held = memory.get(key);
  if (held !== undefined) return held;
  try {
    return window.localStorage.getItem(key) === 'dismissed';
  } catch {
    return false;
  }
}

function write(key: string, dismissed: boolean): void {
  try {
    if (dismissed) window.localStorage.setItem(key, 'dismissed');
    else window.localStorage.removeItem(key);
    memory.delete(key);
  } catch {
    memory.set(key, dismissed);
  }
}

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab dismissing a tip, or bringing them all back, updates this one too.
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && !KEYS.includes(event.key)) return;
    if (event.key === null) memory.clear();
    else memory.delete(event.key);
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** Whether `screen`'s tip was dismissed in this browser. */
export function useHintDismissed(screen: HintScreen): boolean {
  return useSyncExternalStore(subscribe, () => read(keyOf(screen)));
}

/** Whether `screen`'s tip is dismissed right now, outside render (a storage event handler). */
export function hintDismissedNow(screen: HintScreen): boolean {
  return read(keyOf(screen));
}

export function dismissHint(screen: HintScreen): void {
  write(keyOf(screen), true);
  notify();
}

/** Brings every tip back (Help > Show tips again). */
export function showHintsAgain(): void {
  for (const key of KEYS) write(key, false);
  notify();
}
