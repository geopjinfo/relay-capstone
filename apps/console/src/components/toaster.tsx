import { Toast } from '@base-ui/react/toast';
import { useCallback, type JSX, type ReactNode } from 'react';
import { VERBS } from '../copy/copy.js';
import { buttonClass } from './button.js';
import { ICON, X } from './icons.js';

/*
 * Toasts (REQ-353) on Base UI's toast primitives, which already pause the timer while the
 * pointer or focus is on a toast, put the stack in an F6-reachable region, and announce each
 * one through a polite live region (an alert for errors). Enter and exit are CSS transitions on
 * Base UI's starting and ending states; Base UI waits for them before it removes a toast.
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
  const manager = Toast.useToastManager();
  return useCallback(
    (input: ToastInput) => {
      const error = input.tone === 'error';
      const timeout = error
        ? TOAST_TIMEOUT.error
        : input.action === undefined
          ? TOAST_TIMEOUT.plain
          : TOAST_TIMEOUT.withAction;
      return manager.add({
        title: input.title,
        ...(input.description === undefined ? {} : { description: input.description }),
        type: input.tone ?? 'info',
        timeout,
        priority: error ? 'high' : 'low',
        ...(input.action === undefined
          ? {}
          : { actionProps: { children: input.action.label, onClick: input.action.onAction } }),
      });
    },
    [manager],
  );
}

const ROOT =
  'pointer-events-auto grid grid-cols-[1fr_auto] items-start gap-x-3 gap-y-1 rounded-control border border-border-strong bg-surface p-3 text-sm text-fg shadow-popover ' +
  'transition-[opacity,transform] duration-(--dur-base) ease-instrument ' +
  'data-[starting-style]:translate-y-2 data-[starting-style]:opacity-0 ' +
  'data-[ending-style]:opacity-0 data-[ending-style]:duration-[calc(var(--dur-base)*var(--dur-exit-factor))] ' +
  'data-[type=error]:border-danger-solid ' +
  'motion-reduce:translate-y-0 motion-reduce:duration-(--dur-fast) motion-reduce:data-[starting-style]:translate-y-0';

function Toaster(): JSX.Element {
  const { toasts } = Toast.useToastManager();
  return (
    <Toast.Portal>
      <Toast.Viewport
        aria-label="Notifications"
        className="pointer-events-none fixed right-4 bottom-4 z-50 grid w-[22rem] max-w-[calc(100vw-2rem)] gap-2"
      >
        {toasts.map((toast) => (
          <Toast.Root key={toast.id} toast={toast} className={ROOT}>
            <Toast.Content className="contents">
              <div className="grid gap-1">
                <Toast.Title className="m-0 font-medium" />
                <Toast.Description className="m-0 text-fg-muted" />
                {toast.actionProps !== undefined && (
                  <div>
                    <Toast.Action className={buttonClass('secondary')} />
                  </div>
                )}
              </div>
              {/* Base UI hides Close until a stacked pile expands; this stack never piles up. */}
              <Toast.Close
                aria-hidden={false}
                aria-label={VERBS.dismiss}
                className="rounded-control p-1 text-fg-muted hover:bg-hover"
              >
                <X {...ICON} />
              </Toast.Close>
            </Toast.Content>
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

/** Holds the console's toasts; at most three show, older ones wait. */
export function ToastProvider(props: { children: ReactNode }): JSX.Element {
  return (
    <Toast.Provider limit={3}>
      {props.children}
      <Toaster />
    </Toast.Provider>
  );
}
