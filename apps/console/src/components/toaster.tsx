import { lazy, Suspense, useCallback, useEffect, type JSX, type ReactNode } from 'react';
import type { VERBS } from '../copy/copy.js';
import { addToast, closeAllToasts, closeToast } from './toast-manager.js';

/*
 * Toasts (REQ-353) on Base UI's toast primitives, which already pause the timer while the
 * pointer or focus is on a toast, put the stack in an F6-reachable region, and announce each
 * one through a polite live region (an alert for errors). Enter and exit are CSS transitions on
 * Base UI's starting and ending states; Base UI waits for them before it removes a toast.
 * The view is toaster-view.tsx, loaded after first paint (REQ-244).
 */

/** The one follow-up a toast may offer: Undo, View run or Roll back. */
export interface ToastActionInput {
  readonly label: (typeof VERBS)['undo' | 'viewRun' | 'rollBack'];
  readonly onAction: () => void;
}

export interface ToastInput {
  readonly title: string;
  readonly description?: string;
  readonly tone?: 'info' | 'success' | 'error';
  readonly action?: ToastActionInput;
}

// Long enough to read and reach an action; an error stays until it is dismissed (WCAG 2.2.1).
export const TOAST_TIMEOUT = { plain: 5000, withAction: 8000, error: 0 } as const;

/** Shows a toast and returns its id. */
export function useToast(): (input: ToastInput) => string {
  return useCallback((input: ToastInput) => {
    const error = input.tone === 'error';
    const timeout = error
      ? TOAST_TIMEOUT.error
      : input.action === undefined
        ? TOAST_TIMEOUT.plain
        : TOAST_TIMEOUT.withAction;
    const id = crypto.randomUUID();
    const action = input.action;
    return addToast({
      id,
      title: input.title,
      ...(input.description === undefined ? {} : { description: input.description }),
      type: input.tone ?? 'info',
      timeout,
      priority: error ? 'high' : 'low',
      // Base UI's action button doesn't close its toast, so the click does both.
      ...(action === undefined
        ? {}
        : {
            actionProps: {
              children: action.label,
              onClick: () => {
                action.onAction();
                closeToast(id);
              },
            },
          }),
    });
  }, []);
}

/** Closes a toast by the id `useToast` returned; an id already gone is ignored. */
export function useCloseToast(): (id: string) => void {
  return useCallback((id: string) => {
    closeToast(id);
  }, []);
}

/**
 * Closes every toast when `subscribe` reports that the credential has gone, so an Undo can't
 * act for the next person at the browser and a toast's names leave with the session (REQ-362).
 */
export function CloseToastsOnEnd(props: { subscribe: (onEnd: () => void) => () => void }): null {
  const { subscribe } = props;
  useEffect(() => subscribe(closeAllToasts), [subscribe]);
  return null;
}

// Started at module load so the chunk is fetched right after first paint.
// A chunk that fails to load (a deploy replaced it, the network dropped) leaves the page
// working without toasts rather than taking the app down with it.
const loadView = import('./toaster-view.js')
  .then((m) => ({ default: m.ToasterView }))
  .catch(() => ({ default: NoToasts }));
const ToasterView = lazy(() => loadView);

function NoToasts(): JSX.Element {
  return <></>;
}

/** Holds the console's toasts; at most three show, older ones wait. */
export function ToastProvider(props: { children: ReactNode }): JSX.Element {
  return (
    <>
      {props.children}
      <Suspense fallback={null}>
        <ToasterView />
      </Suspense>
    </>
  );
}
