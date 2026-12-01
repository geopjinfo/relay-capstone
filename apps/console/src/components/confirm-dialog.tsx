import { AlertDialog } from '@base-ui/react/alert-dialog';
import type { JSX, ReactNode } from 'react';
import { buttonClass } from './button.js';

/** What a confirm asks: a title, what will happen, and the button that does it. */
export interface ConfirmCopy {
  title: string;
  description: ReactNode;
  confirm: string;
  /** Destructive when the action discards something, such as a pending draft. */
  destructive?: boolean;
}

/**
 * A modal confirm for an action that changes what runs (REQ-250): nothing happens until its
 * button is pressed. Closing returns focus to the button that opened it; the page moves it on
 * once the action succeeds, so a refusal leaves it beside its error.
 */
export function ConfirmDialog(props: {
  copy: ConfirmCopy | null;
  onCancel: () => void;
  onConfirm: () => void;
}): JSX.Element {
  const { copy, onCancel, onConfirm } = props;
  return (
    <AlertDialog.Root
      open={copy !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 bg-black/40" />
        <AlertDialog.Popup className="fixed top-1/2 left-1/2 grid w-[28rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-control border border-border-strong bg-surface p-4 text-fg">
          {copy !== null && (
            <>
              <AlertDialog.Title className="m-0 text-base">{copy.title}</AlertDialog.Title>
              <AlertDialog.Description className="m-0 text-sm text-fg-muted">
                {copy.description}
              </AlertDialog.Description>
              <div className="flex justify-end gap-2">
                <AlertDialog.Close className={buttonClass('secondary')}>Cancel</AlertDialog.Close>
                <button
                  type="button"
                  className={buttonClass(copy.destructive === true ? 'destructive' : 'primary')}
                  onClick={onConfirm}
                >
                  {copy.confirm}
                </button>
              </div>
            </>
          )}
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
