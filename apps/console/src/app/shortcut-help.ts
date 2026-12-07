/*
 * Lets a control outside the keyboard layer (the Help menu, REQ-364) open the shortcut list
 * that `?` opens (REQ-254), without the two modules importing each other.
 */
const listeners = new Set<() => void>();

export function openShortcutHelp(): void {
  for (const listener of listeners) listener();
}

export function onShortcutHelp(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
