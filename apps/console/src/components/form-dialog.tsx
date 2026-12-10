import { AlertDialog } from '@base-ui/react/alert-dialog';
import { useId, type JSX, type ReactNode, type SyntheticEvent } from 'react';
import { buttonClass } from './button.js';

/**
 * A modal form that starts something (REQ-251): a title, what will happen, the fields, and a
 * submit button. Nothing is sent until it's pressed. Cancel or Escape returns focus to the button
 * that opened it; after a submit (`returnFocus` false) the page places focus itself once the
 * request answers, so the closing dialog can't take it back.
 */
export function FormDialog(props: {
  open: boolean;
  title: string;
  description: ReactNode;
  submit: string;
  submitDisabled?: boolean;
  /** Said beside a disabled submit: what turns it on. */
  submitHint?: string | undefined;
  onCancel: () => void;
  onSubmit: () => void;
  returnFocus: boolean;
  children: ReactNode;
}): JSX.Element {
  const { open, onCancel, onSubmit } = props;
  const hintId = useId();
  const hint = props.submitDisabled === true ? props.submitHint : undefined;
  const submit = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    onSubmit();
  };
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 scrim scrim-fade" />
        <AlertDialog.Popup
          finalFocus={props.returnFocus}
          className="overlay-spring fixed top-1/2 left-1/2 grid max-h-[calc(100vh-2rem)] w-[32rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto rounded-dialog border border-border-strong bg-surface p-4 text-fg"
        >
          {open && (
            <form onSubmit={submit} className="grid gap-3" noValidate>
              <AlertDialog.Title className="m-0 text-base">{props.title}</AlertDialog.Title>
              <AlertDialog.Description className="m-0 text-sm text-fg-muted">
                {props.description}
              </AlertDialog.Description>
              {props.children}
              {hint !== undefined && (
                <p id={hintId} className="m-0 text-right text-sm text-fg-muted">
                  {hint}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <AlertDialog.Close className={buttonClass('secondary')}>Cancel</AlertDialog.Close>
                <button
                  type="submit"
                  disabled={props.submitDisabled}
                  aria-describedby={hint === undefined ? undefined : hintId}
                  className={buttonClass('primary')}
                >
                  {props.submit}
                </button>
              </div>
            </form>
          )}
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/** A JSON object input with its parse error tied to it, for trigger and re-run input. */
export function JsonField(props: {
  id: string;
  label: string;
  value: string;
  error: string | null;
  onChange: (text: string) => void;
}): JSX.Element {
  const errorId = `${props.id}-error`;
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={props.id}>{props.label}</label>
      <textarea
        id={props.id}
        value={props.value}
        rows={8}
        spellCheck={false}
        className="font-mono text-xs"
        aria-invalid={props.error !== null}
        aria-describedby={props.error === null ? undefined : errorId}
        onChange={(e) => {
          props.onChange(e.currentTarget.value);
        }}
      />
      {props.error !== null && (
        <p id={errorId} className="m-0 text-danger-text">
          {props.error}
        </p>
      )}
    </div>
  );
}
