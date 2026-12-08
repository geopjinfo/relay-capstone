import { Dialog } from '@base-ui/react/dialog';
import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { useAnnounce } from '../app/announcer.js';
import type { OpenDialog } from '../app/keyboard-shortcuts.js';
import { hrefFor } from '../app/router.js';
import { buttonClass } from './button.js';
import { GO_KEYS, type NavTarget } from '../app/shortcuts.js';
import { toggleView, useView } from '../app/view.js';

/** One thing the palette can do: open a page, or run a console action. */
export interface Command {
  readonly id: string;
  readonly label: string;
  /** Shown beside the label: the shortcut that does the same, or where it goes. */
  readonly hint: string;
  readonly run: { kind: 'href'; href: string } | { kind: 'view' } | { kind: 'help' };
}

/** The palette's commands, nav pages first, in the nav's order (REQ-254). */
export function commandsFor(nav: readonly NavTarget[], view: 'simple' | 'developer'): Command[] {
  const pages: Command[] = nav.map((item) => {
    const key = GO_KEYS[item.label];
    return {
      id: `go:${item.href}`,
      label: `Go to ${item.label}`,
      hint: key === undefined ? '' : `G ${key.toUpperCase()}`,
      run: { kind: 'href', href: item.href },
    };
  });
  // Appearance is every signed-in member's own; the admin pages stay behind Settings, which
  // knows which of them this role and deployment may open.
  const appearance: Command[] = nav.some((item) => item.label === 'Settings')
    ? [
        {
          id: 'go:appearance',
          label: 'Go to Appearance',
          hint: '',
          run: { kind: 'href', href: hrefFor({ name: 'settings', page: 'appearance' }) },
        },
      ]
    : [];
  return [
    ...pages,
    ...appearance,
    {
      id: 'view',
      label: view === 'simple' ? 'Switch to Developer view' : 'Switch to Simple view',
      hint: 'Shift D',
      run: { kind: 'view' },
    },
    { id: 'help', label: 'Show keyboard shortcuts', hint: '?', run: { kind: 'help' } },
  ];
}

/** Commands whose label holds every word typed, in any order, ignoring case. */
export function filterCommands(commands: readonly Command[], query: string): Command[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '');
  return commands.filter((c) => {
    const label = c.label.toLowerCase();
    return words.every((w) => label.includes(w));
  });
}

// Open and close run at dialog speed, exits at three quarters; results never animate (REQ-347).
const POPUP_MOTION =
  'transition-[opacity,scale] duration-(--dur-base) ease-instrument ' +
  'data-[starting-style]:scale-98 data-[starting-style]:opacity-0 ' +
  'data-[ending-style]:opacity-0 data-[ending-style]:duration-[calc(var(--dur-base)*var(--dur-exit-factor))] ' +
  'motion-cut:scale-100 motion-cut:data-[starting-style]:scale-100';

const POPUP =
  'fixed top-[15vh] left-1/2 grid max-h-[70vh] w-[36rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 gap-3 overflow-hidden rounded-dialog border border-border-strong bg-surface p-4 text-fg ' +
  POPUP_MOTION;

function Palette(props: {
  searchId: string;
  nav: readonly NavTarget[];
  /** Closes the palette, then goes to `href` when one is given. */
  onDone: (href: string | null) => void;
  onHelp: () => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const announce = useAnnounce();
  const presses = useRef(0);
  const view = useView();
  const shown = filterCommands(commandsFor(props.nav, view), query);
  const at = Math.min(active, shown.length - 1);
  const chosen = at >= 0 ? shown[at] : undefined;

  const run = (command: Command): void => {
    switch (command.run.kind) {
      case 'href':
        props.onDone(command.run.href);
        return;
      case 'view':
        presses.current += 1;
        announce(
          `palette-view:${String(presses.current)}`,
          toggleView() === 'simple' ? 'Simple view' : 'Developer view',
        );
        props.onDone(null);
        return;
      case 'help':
        props.onHelp();
        return;
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    const last = shown.length - 1;
    // Home and End stay the text field's own: they move the caret.
    const move = { ArrowDown: at + 1, ArrowUp: at - 1 }[e.key];
    if (move !== undefined && last >= 0) {
      e.preventDefault();
      setActive(Math.max(0, Math.min(last, move)));
    } else if (e.key === 'Enter' && chosen !== undefined) {
      e.preventDefault();
      run(chosen);
    }
  };

  return (
    <>
      <Dialog.Title className="m-0 text-base">Command palette</Dialog.Title>
      <Dialog.Description className="sr-only">
        Type to filter, Up and Down to choose, Enter to go.
      </Dialog.Description>
      <label htmlFor={props.searchId} className="sr-only">
        Command
      </label>
      <input
        id={props.searchId}
        role="combobox"
        aria-expanded={shown.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={chosen === undefined ? undefined : `${listId}-${chosen.id}`}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
        placeholder="Go to a page or run an action"
        className="rounded-control border border-border-strong bg-bg px-2 py-1 text-fg"
      />
      {shown.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Commands"
          className="m-0 grid list-none gap-0.5 overflow-y-auto p-0"
        >
          {shown.map((command, i) => (
            <li
              key={command.id}
              id={`${listId}-${command.id}`}
              role="option"
              aria-selected={i === at}
              // Arrows move the choice past a short screen's edge; keep it in sight.
              ref={i === at ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
              onPointerMove={() => {
                setActive(i);
              }}
              onClick={() => {
                run(command);
              }}
              className="flex cursor-pointer items-center justify-between gap-3 rounded-control px-2 py-1 aria-selected:bg-subtle"
            >
              <span>{command.label}</span>
              {command.hint !== '' && (
                <kbd className="font-mono text-xs text-fg-muted">{command.hint}</kbd>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* Mounted empty, so the text arriving in it is what a screen reader announces. */}
      <p role="status" className="m-0 text-sm text-fg-muted empty:hidden">
        {shown.length === 0 ? 'No command matches.' : ''}
      </p>
    </>
  );
}

function ShortcutList(props: { nav: readonly NavTarget[] }): JSX.Element {
  const goRows = props.nav.flatMap((item) => {
    const key = GO_KEYS[item.label];
    return key === undefined
      ? []
      : [{ keys: `G then ${key.toUpperCase()}`, what: `Go to ${item.label}` }];
  });
  const rows = [
    { keys: 'Ctrl K or ⌘ K', what: 'Open the command palette' },
    { keys: '?', what: 'Show these shortcuts' },
    ...goRows,
    { keys: 'J', what: 'Next row in the list' },
    { keys: 'K', what: 'Previous row in the list' },
    { keys: 'Shift D', what: 'Switch Simple and Developer view' },
    { keys: 'Esc', what: 'Close a dialog' },
  ];
  return (
    <>
      <Dialog.Title className="m-0 text-base">Keyboard shortcuts</Dialog.Title>
      <Dialog.Description className="m-0 text-sm text-fg-muted">
        Single-letter shortcuts do nothing while you type in a field.
      </Dialog.Description>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 overflow-y-auto text-sm">
        {rows.map((row) => (
          <div key={row.keys} className="contents">
            <dt>
              <kbd className="font-mono text-xs">{row.keys}</kbd>
            </dt>
            <dd className="m-0">{row.what}</dd>
          </div>
        ))}
      </dl>
      <div className="flex justify-end">
        <Dialog.Close className={buttonClass('secondary')}>Close</Dialog.Close>
      </div>
    </>
  );
}

/**
 * The palette and the shortcut list (REQ-254), on Base UI's modal Dialog: focus stays inside
 * while open, Escape or a click outside closes it, and focus goes back where it was unless the
 * palette moved to another page, where the page places it.
 */
export function ShortcutDialogs(props: {
  open: OpenDialog;
  nav: readonly NavTarget[];
  goTo: (href: string) => void;
  onOpenChange: (open: OpenDialog) => void;
  /** Where focus goes on close when the opener is gone (a menu item that has unmounted). */
  returnTo?: HTMLElement | null;
}): JSX.Element {
  // The page picked, gone to only as the popup lets go of focus, so the move isn't fought by
  // the focus trap; the jump itself then places focus, on the new page or back where it was.
  const pending = useRef<string | null>(null);
  const searchId = useId();
  const { open, onOpenChange } = props;
  return (
    <Dialog.Root
      open={open !== null}
      onOpenChange={(next) => {
        if (!next) onOpenChange(null);
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 scrim" />
        <Dialog.Popup
          initialFocus={() => (open === 'palette' ? document.getElementById(searchId) : true)}
          finalFocus={() => {
            const href = pending.current;
            pending.current = null;
            if (href === null) return props.returnTo ?? true;
            props.goTo(href);
            return false;
          }}
          className={POPUP}
        >
          {open === 'palette' && (
            <Palette
              searchId={searchId}
              nav={props.nav}
              onDone={(href) => {
                pending.current = href;
                onOpenChange(null);
              }}
              onHelp={() => {
                onOpenChange('help');
              }}
            />
          )}
          {open === 'help' && <ShortcutList nav={props.nav} />}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
