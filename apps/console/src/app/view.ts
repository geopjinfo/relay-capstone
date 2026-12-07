import { useSyncExternalStore } from 'react';
import type { WorkspaceRole } from '@relay/contract';
import { savePreference, subscribePreferences } from './settings.js';

export type View = 'simple' | 'developer';

/** The view on `<html>`; anything but "simple" reads as Developer, the brand default. */
export function currentView(): View {
  return document.documentElement.dataset.view === 'simple' ? 'simple' : 'developer';
}

export function subscribeView(listener: () => void): () => void {
  return subscribePreferences((name) => {
    if (name === 'view') listener();
  });
}

/**
 * The view a member starts in when nothing is saved (REQ-359): approvers and viewers decide and
 * read, so they get plain words; anyone who builds or runs the workspace gets Developer. No role
 * (a non-member, or an api that doesn't say) keeps the brand default.
 */
export function defaultViewFor(role: WorkspaceRole | undefined): View {
  return role === 'approver' || role === 'viewer' ? 'simple' : 'developer';
}

/** Switches and saves the view, as Appearance would. Returns the view now in place. */
export function toggleView(): View {
  const next: View = currentView() === 'simple' ? 'developer' : 'simple';
  savePreference('view', next);
  return next;
}

/** Re-renders on every change of view, wherever it was made (REQ-359). */
export function useView(): View {
  return useSyncExternalStore(subscribeView, currentView);
}

// Inputs that take no typed text, so a capital D there can only be the shortcut.
const KEYLESS_INPUTS = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
]);

/** True when a key press there types text, so a single-key shortcut must leave it alone. */
export function takesText(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.isContentEditable ||
    target.closest('[contenteditable]:not([contenteditable="false"])')
  )
    return true;
  if (target instanceof HTMLInputElement) return !KEYLESS_INPUTS.has(target.type);
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

/** `Shift+D`, held alone, outside anything that takes typed text (REQ-359). */
export function isViewShortcut(event: KeyboardEvent): boolean {
  return (
    !event.defaultPrevented &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.repeat &&
    event.key.toLowerCase() === 'd' &&
    !takesText(event.target)
  );
}
