import { Toast } from '@base-ui/react/toast';
import { useEffect, type JSX } from 'react';
import { VERBS } from '../copy/copy.js';
import { buttonClass } from './button.js';
import { ICON, X } from './icons.js';
import { markToasterReady, toastManager } from './toast-manager.js';

const ROOT =
  'pointer-events-auto grid grid-cols-[1fr_auto] items-start gap-x-3 gap-y-1 rounded-control border border-border-strong bg-surface p-3 text-sm text-fg shadow-popover ' +
  'transition-[opacity,translate] duration-(--dur-base) ease-instrument ' +
  'data-[starting-style]:translate-y-2 data-[starting-style]:opacity-0 ' +
  'data-[ending-style]:opacity-0 data-[ending-style]:duration-[calc(var(--dur-base)*var(--dur-exit-factor))] ' +
  'data-[type=error]:border-danger-solid ' +
  // Past the limit Base UI keeps a toast mounted but inert, its timer still running; it leaves
  // the layout until a newer one goes, so a plain one may expire unseen, an error never does.
  'data-[limited]:hidden ' +
  'motion-cut:translate-y-0 motion-cut:duration-(--dur-fast) motion-cut:data-[starting-style]:translate-y-0';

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
            {/* How long Undo lasts, as a line that runs down with the timer (D-2154). */}
            {toast.actionProps !== undefined && (toast.timeout ?? 0) > 0 && (
              <span aria-hidden="true" data-countdown="" className="toast-countdown col-span-2" />
            )}
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

/** Tells the queue the Provider above has subscribed, so held toasts can flow. */
function Ready(): null {
  useEffect(() => {
    markToasterReady();
  }, []);
  return null;
}

// Ready is a later sibling: React runs the Provider subtree's effects first, so it has subscribed.
export default function ToasterView(): JSX.Element {
  return (
    <>
      <Toast.Provider toastManager={toastManager} limit={3}>
        <Toaster />
      </Toast.Provider>
      <Ready />
    </>
  );
}
