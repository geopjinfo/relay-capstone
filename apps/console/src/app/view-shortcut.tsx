import { useEffect, useRef } from 'react';
import { useAnnounce } from './announcer.js';
import { isViewShortcut, toggleView } from './view.js';

/** `Shift+D` for a signed-in session (REQ-359); a token tab never mounts it. */
export function ViewShortcut(): null {
  const announce = useAnnounce();
  // A fresh key per press: the announcer holds a repeat of one key for 5 s, and each switch is news.
  const presses = useRef(0);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!isViewShortcut(event)) return;
      event.preventDefault();
      presses.current += 1;
      announce(
        `view:${String(presses.current)}`,
        toggleView() === 'simple' ? 'Simple view' : 'Developer view',
      );
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [announce]);
  return null;
}
