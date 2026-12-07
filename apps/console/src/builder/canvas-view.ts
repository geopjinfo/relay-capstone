import { MOTION } from '../motion/tokens.js';
import { prefersReducedMotion } from '../motion/reduced.js';

export type ViewAction = 'in' | 'out' | 'actual' | 'fit';

/** Keys shown on the toolbar buttons (`aria-keyshortcuts`) and read by `viewActionFor`. */
export const VIEW_KEYS = { in: '=', out: '-', actual: '0', fit: 'F' } as const;

function takesText(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (!(target instanceof HTMLInputElement)) return false;
  return !['button', 'checkbox', 'radio', 'range', 'reset', 'submit'].includes(target.type);
}

/**
 * The canvas zoom key for a key press inside the canvas, if it is one (REQ-515). Shift is
 * allowed because "+" needs it on most layouts; Ctrl, Cmd and Alt are left to the browser.
 */
export function viewActionFor(event: KeyboardEvent): ViewAction | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (takesText(event.target)) return null;
  switch (event.key) {
    case '=':
    case '+':
      return 'in';
    case '-':
    case '_':
      return 'out';
    case '0':
      return 'actual';
    case 'f':
    case 'F':
      return 'fit';
    default:
      return null;
  }
}

/** How long a zoom or pan the person asked for takes: the "base" motion token, or none. */
export function viewDuration(): number {
  return prefersReducedMotion() ? 0 : MOTION.base;
}
