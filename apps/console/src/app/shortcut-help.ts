/*
 * Lets a control outside the keyboard layer (the Help menu, REQ-364) open the shortcut list
 * that `?` opens (REQ-254), without the two modules importing each other.
 */
const listeners = new Set<(back: HTMLElement | null) => void>();

/** `back` takes focus when the list closes, since the menu item that asked is gone by then. */
export function openShortcutHelp(back: HTMLElement | null): void {
  for (const listener of listeners) listener(back);
}

export function onShortcutHelp(listener: (back: HTMLElement | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const paletteListeners = new Set<(back: HTMLElement | null) => void>();

/** The top bar's search box opens the palette Ctrl+K opens (D-2282); `back` takes focus after. */
export function openPalette(back: HTMLElement | null): void {
  for (const listener of paletteListeners) listener(back);
}

export function onPalette(listener: (back: HTMLElement | null) => void): () => void {
  paletteListeners.add(listener);
  return () => {
    paletteListeners.delete(listener);
  };
}
