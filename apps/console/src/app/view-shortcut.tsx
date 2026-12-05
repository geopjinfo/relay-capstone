import { useEffect } from 'react';
import { useAnnounce } from './announcer.js';
import { isViewShortcut, toggleView } from './view.js';

/** `Shift+D` for a signed-in session (REQ-359); a token tab never mounts it. */
export function ViewShortcut(): null {
  const announce = useAnnounce();
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!isViewShortcut(event)) return;
      event.preventDefault();
      announce('view', toggleView() === 'simple' ? 'Simple view' : 'Developer view');
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [announce]);
  return null;
}
