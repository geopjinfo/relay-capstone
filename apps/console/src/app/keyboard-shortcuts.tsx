import { useRouter } from '@tanstack/react-router';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { SectionBoundary } from '../components/section-boundary.js';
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

// Open popups own their keys: dialogs, and menus or listboxes whose typeahead takes letters.
const POPUP_OPEN = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * Moves to a console address through the router, so a page's leave guard (an API key or webhook
 * secret still being issued) can still refuse it, then puts focus on the new page's main region (WCAG 2.4.3).
 * Returns false when the address didn't change, so the caller keeps focus where it was.
 */
export function useGoTo(): (href: string) => boolean {
  const { history } = useRouter();
  return useCallback(
    (href: string) => {
      const before = history.location.href;
      history.push(href.slice(1));
      if (history.location.href === before) return false;
      document.getElementById('main')?.focus();
      return true;
    },
    [history],
  );
}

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
  const goTo = useGoTo();
  const { nav } = props;
  // The shell rebuilds its nav on every render; the listener reads the latest without re-adding.
  const navRef = useRef(nav);
  useEffect(() => {
    navRef.current = nav;
  }, [nav]);
  const goUntil = useRef(0);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (document.querySelector(POPUP_OPEN) !== null) {
        // Ctrl+K inside the open palette mustn't fall through to the browser's own search.
        if (shortcutFor(event)?.kind === 'palette') event.preventDefault();
        return;
      }
      const afterGo = goUntil.current > Date.now();
      goUntil.current = 0;
      const shortcut = shortcutFor(event, afterGo);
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
        case 'go_to': {
          const target = goTarget(navRef.current, shortcut.key);
          if (target === null) return;
          event.preventDefault();
          goTo(target.href);
          return;
        }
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
  }, [announce, goTo]);

  if (!loaded) return null;
  return (
    // A chunk that won't load (an old tab after a deploy) costs the palette, not the shell.
    <SectionBoundary fallback="Keyboard shortcuts couldn't load. Reload the page to use them.">
      <Suspense fallback={null}>
        <ShortcutDialogs open={open} nav={nav} goTo={goTo} onOpenChange={setOpen} />
      </Suspense>
    </SectionBoundary>
  );
}
