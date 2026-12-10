import { AlertDialog } from '@base-ui/react/alert-dialog';
import { useId, useState, type JSX, type ReactNode, type SyntheticEvent } from 'react';
import { buttonClass } from './button.js';

/** What a confirm asks: a title, what will happen, and the button that does it. */
export interface ConfirmCopy {
  title: string;
  description: ReactNode;
  confirm: string;
  /** Destructive when the action discards something, such as a pending draft. */
  destructive?: boolean;
  /** The button that backs out; "Cancel" unless that word is the action itself. */
  dismiss?: string;
  /**
   * A name the user must type before the button works (REQ-362), for actions that can't be
   * taken back and break callers at once, such as revoking a key.
   */
  typeToConfirm?: string;
}

/**
 * A typed name against the real one: a text field drops line breaks and a keyboard types the
 * composed form, so both sides fold whitespace runs to one space and normalise to NFC.
 */
function comparable(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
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
  const [typed, setTyped] = useState('');
  const fieldId = useId();
  const phrase = copy?.typeToConfirm;
  const ready = phrase === undefined || comparable(typed) === comparable(phrase);
  // However the confirm closes, by its own buttons or by the page, the next one starts empty.
  const open = copy !== null;
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) setTyped('');
  }

  const submit = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (!ready) return;
    setTyped('');
    onConfirm();
  };

  return (
    <AlertDialog.Root
      open={copy !== null}
      onOpenChange={(open) => {
        if (!open) {
          setTyped('');
          onCancel();
        }
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 scrim scrim-fade" />
        <AlertDialog.Popup className="overlay-spring fixed top-1/2 left-1/2 grid w-[28rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-dialog border border-border-strong bg-surface p-4 text-fg">
          {copy !== null && (
            <form onSubmit={submit} className="grid gap-3">
              <AlertDialog.Title className="m-0 text-base">{copy.title}</AlertDialog.Title>
              <AlertDialog.Description className="m-0 text-sm text-fg-muted">
                {copy.description}
              </AlertDialog.Description>
              {phrase !== undefined && (
                <div className="grid gap-1 text-sm">
                  <label htmlFor={fieldId} className="wrap-anywhere">
                    Type <strong>{phrase}</strong> to confirm
                  </label>
                  <input
                    id={fieldId}
                    type="text"
                    value={typed}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setTyped(e.currentTarget.value);
                    }}
                  />
                </div>
              )}
              <div className="flex justify-end gap-2">
                <AlertDialog.Close className={buttonClass('secondary')}>
                  {copy.dismiss ?? 'Cancel'}
                </AlertDialog.Close>
                {/* aria-disabled, not disabled, so Tab still reaches it and reads it as unavailable. */}
                <button
                  type="submit"
                  aria-disabled={!ready}
                  className={buttonClass(copy.destructive === true ? 'destructive' : 'primary')}
                >
                  {copy.confirm}
                </button>
              </div>
            </form>
          )}
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
