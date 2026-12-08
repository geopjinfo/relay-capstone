import { takesText } from './view.js';

/** A page the shell's nav links to, as the palette and `G X` reach it. */
export interface NavTarget {
  readonly label: string;
  readonly href: string;
}

/** The second key of `G X` for each nav label; a page that isn't in the nav has no key. */
export const GO_KEYS: Readonly<Record<string, string>> = {
  Overview: 'o',
  Workflows: 'w',
  Runs: 'r',
  Approvals: 'a',
  'Audit log': 'l',
  'AI requests': 'q',
  'AI usage': 'u',
  Integrations: 'i',
  Settings: 's',
};

/** How long `G` waits for its second key, in ms. */
export const GO_WINDOW_MS = 1_500;

export type Shortcut =
  | { kind: 'palette' }
  | { kind: 'help' }
  | { kind: 'go' }
  | { kind: 'go_to'; key: string }
  | { kind: 'row'; step: 1 | -1 };

/** Ctrl+K or Cmd+K, wherever focus is: it types nothing, so a text field can't lose a key. */
export function isPaletteKey(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'k'
  );
}

/**
 * What a key press asks for (REQ-254), or null. Single keys are WCAG 2.1.4 character
 * shortcuts, so they never fire in a text field or with Ctrl, Alt or Meta held.
 */
export function shortcutFor(event: KeyboardEvent, afterGo = false): Shortcut | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (isPaletteKey(event)) return { kind: 'palette' };
  if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return null;
  if (takesText(event.target)) return null;
  // The key after `G` is itself a single-key shortcut, so it passes the same guards first.
  if (afterGo && !event.shiftKey && /^[a-z]$/i.test(event.key))
    return { kind: 'go_to', key: event.key };
  // `?` is Shift+/ on most layouts, so Shift is allowed for it alone.
  if (event.key === '?') return { kind: 'help' };
  if (event.shiftKey) return null;
  switch (event.key) {
    case 'g':
      return { kind: 'go' };
    case 'j':
      return { kind: 'row', step: 1 };
    case 'k':
      return { kind: 'row', step: -1 };
    default:
      return null;
  }
}

/** The nav target the key after `G` names, if the nav has it. */
export function goTarget(nav: readonly NavTarget[], key: string): NavTarget | null {
  return nav.find((item) => GO_KEYS[item.label] === key.toLowerCase()) ?? null;
}

/** The first link or button in each row of the page's lists, in reading order. */
export function rowTargets(main: HTMLElement): HTMLElement[] {
  const rows = main.querySelectorAll<HTMLElement>('tbody > tr, ul > li');
  const targets: HTMLElement[] = [];
  for (const row of rows) {
    const target = row.querySelector<HTMLElement>('a[href], button:not(:disabled)');
    // An outer item whose first link sits in a nested item would list that link twice.
    if (target !== null && !targets.includes(target)) targets.push(target);
  }
  return targets;
}

/**
 * The row target `J` or `K` moves to: the next or previous row from the one holding focus, the
 * first row (or last, for `K`) when focus is in none. Stops at the ends rather than wrapping, so
 * holding the key doesn't spin through a long list.
 */
export function nextRow(
  targets: readonly HTMLElement[],
  focused: Element | null,
  step: 1 | -1,
): HTMLElement | null {
  if (targets.length === 0) return null;
  const at =
    focused === null
      ? -1
      : targets.findIndex((t) => t === focused || t.closest('tr, li')?.contains(focused));
  if (at === -1) return step === 1 ? (targets[0] ?? null) : (targets.at(-1) ?? null);
  return targets[at + step] ?? null;
}
