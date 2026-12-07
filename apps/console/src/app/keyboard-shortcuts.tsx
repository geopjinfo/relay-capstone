import { lazy, Suspense, useEffect, useRef, useState, type JSX } from 'react';
import { useAnnounce } from './announcer.js';
import {
  goTarget,
  GO_WINDOW_MS,
  nextRow,
  rowTargets,
  shortcutFor,
  type NavTarget,
} from './shortcuts.js';

// The dialogs load on first use, so the shell's first paint carries only the key listener (REQ-244).
const ShortcutDialogs = lazy(async () => {
  const m = await import('../components/command-palette.js');
  return { default: m.ShortcutDialogs };
});

export type OpenDialog = 'palette' | 'help' | null;

/**
 * The console's keyboard layer for a signed-in session (REQ-254): Ctrl/Cmd+K opens the command
 * palette, `?` lists the shortcuts, `G` then a letter jumps to a nav page, and `J`/`K` move
 * focus down and up the rows of the page's list. A token tab never mounts it, so v1 keeps its
 * keys.
 */
export function KeyboardShortcuts(props: { nav: readonly NavTarget[] }): JSX.Element | null {
  const [open, setOpen] = useState<OpenDialog>(null);
  // Mounted on first open and kept, so a second open doesn't wait on the chunk again.
  const [loaded, setLoaded] = useState(false);
  const announce = useAnnounce();
  const { nav } = props;
  const goUntil = useRef(0);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      // A modal holds focus; its own keys (Escape, arrows, Enter) are its business.
      if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return;
      const pendingGo = goUntil.current > Date.now();
      goUntil.current = 0;
      if (
        pendingGo &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        event.key.length === 1
      ) {
        const target = goTarget(nav, event.key);
        if (target !== null) {
          event.preventDefault();
          window.location.hash = target.href;
          return;
        }
      }
      const shortcut = shortcutFor(event);
      if (shortcut === null) return;
      switch (shortcut.kind) {
        case 'palette':
        case 'help':
          event.preventDefault();
          setLoaded(true);
          setOpen(shortcut.kind);
          return;
        case 'go':
          goUntil.current = Date.now() + GO_WINDOW_MS;
          return;
        case 'row': {
          const main = document.getElementById('main');
          if (main === null) return;
          const targets = rowTargets(main);
          const target = nextRow(targets, document.activeElement, shortcut.step);
          if (target === null) {
            if (targets.length === 0) announce('rows:none', 'No list on this page');
            return;
          }
          event.preventDefault();
          target.focus();
          target.scrollIntoView({ block: 'nearest' });
          return;
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [announce, nav]);

  if (!loaded) return null;
  return (
    <Suspense fallback={null}>
      <ShortcutDialogs open={open} nav={nav} onOpenChange={setOpen} />
    </Suspense>
  );
}
