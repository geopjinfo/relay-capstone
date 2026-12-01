import { useRef, useState, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { parseJsonObject } from '../app/json-input.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { useRerun } from '../hooks/use-run-actions.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog, JsonField } from './form-dialog.js';
import { RunStarted, SIDE_EFFECTS } from './run-started.js';

type InputChoice = 'same' | 'edit';

/**
 * Re-run a finished run (REQ-230, REQ-251): the version (this run's, the default, or the one
 * that serves now) and the same input or an edited one, prefilled with this run's. The choices
 * are kept until a re-run starts, so after a refusal the confirm reopens as it was sent.
 */
export function RerunButton(props: { run: Run }): JSX.Element {
  const { run } = props;
  const rerun = useRerun(run.run_id);
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [prepared, setPrepared] = useState(false);
  const [version, setVersion] = useState<'original' | 'current'>('original');
  const [choice, setChoice] = useState<InputChoice>('same');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const focus = useFocusRequest(!rerun.isPending);

  const submit = (): void => {
    let input: Record<string, unknown> | undefined;
    if (choice === 'edit') {
      const parsed = parseJsonObject(text);
      if (!parsed.ok) {
        setError(parsed.message);
        return;
      }
      input = parsed.value;
    }
    setSubmitted(true);
    setOpen(false);
    setStarted(null);
    rerun.mutate(
      { version, ...(input === undefined ? {} : { input }) },
      {
        onSuccess: (res) => {
          setPrepared(false);
          setStarted(res.run_id);
          focus(status);
        },
        onError: () => {
          focus(button);
        },
      },
    );
  };

  return (
    <>
      <Button
        ref={button}
        variant="secondary"
        disabled={rerun.isPending}
        onClick={() => {
          if (!prepared) {
            setVersion('original');
            setChoice('same');
            setText(JSON.stringify(run.input, null, 2));
            setPrepared(true);
          }
          setError(null);
          setSubmitted(false);
          setOpen(true);
        }}
      >
        {rerun.isPending ? 'Starting...' : 'Re-run'}
      </Button>
      <RunStarted runId={started} text="Re-run queued." ref={status} />
      {rerun.isError && <ErrorBanner error={rerun.error} />}
      <FormDialog
        open={open}
        returnFocus={!submitted}
        title={`Re-run ${run.run_id}?`}
        description={`Starts a new run with its own id; this one stays as it is. Side effects this run made may happen again. ${SIDE_EFFECTS}`}
        submit="Re-run"
        onCancel={() => {
          setOpen(false);
        }}
        onSubmit={submit}
      >
        <fieldset className="m-0 grid gap-1 border-0 p-0 text-sm">
          <legend className="mb-1">Version</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="rerun-version"
              checked={version === 'original'}
              onChange={() => {
                setVersion('original');
              }}
            />
            The version this run used
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="rerun-version"
              checked={version === 'current'}
              onChange={() => {
                setVersion('current');
              }}
            />
            The version that serves now
          </label>
        </fieldset>
        <fieldset className="m-0 grid gap-1 border-0 p-0 text-sm">
          <legend className="mb-1">Input</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="rerun-input"
              checked={choice === 'same'}
              onChange={() => {
                setChoice('same');
                setError(null);
              }}
            />
            The same input
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="rerun-input"
              checked={choice === 'edit'}
              onChange={() => {
                setChoice('edit');
              }}
            />
            Edit the input
          </label>
        </fieldset>
        {choice === 'edit' && (
          <JsonField
            id="rerun-input"
            label="New input (a JSON object)"
            value={text}
            error={error}
            onChange={(t) => {
              setText(t);
              setError(null);
            }}
          />
        )}
      </FormDialog>
    </>
  );
}
