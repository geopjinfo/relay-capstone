import { useRef, useState, type JSX, type RefObject } from 'react';
import type { Run, Workflow } from '@relay/contract';
import { parseJsonObject } from '../app/json-input.js';
import { hrefFor } from '../app/router.js';
import { isTerminal } from '../hooks/polling.js';
import { useRerun, useTriggerRun } from '../hooks/use-run-actions.js';
import { Button } from './button.js';
import { CancelRunButton } from './cancel-run-button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog, JsonField } from './form-dialog.js';

const SIDE_EFFECTS =
  'Its steps really run: messages are sent and requests are made, and approval steps wait for a decision.';

/** Where a new run is announced: focusable, so the page can move focus to it and its link. */
function Started({
  runId,
  text,
  ref,
}: {
  runId: string | null;
  text: string;
  ref: RefObject<HTMLParagraphElement | null>;
}): JSX.Element {
  return (
    <p role="status" ref={ref} tabIndex={-1} className="m-0 text-sm">
      {runId !== null && (
        <>
          {text} <a href={hrefFor({ name: 'run', runId })}>Open run {runId}</a>
        </>
      )}
    </p>
  );
}

/**
 * Run now, on a workflow's page for a signed-in session (REQ-251): a confirm with the trigger
 * input as JSON, sent as `POST /workflows/{id}/trigger` with an Idempotency-Key made when the
 * confirm opens, so a retried request starts one run. A draft can't run until it's published.
 */
export function TriggerRun(props: { workflow: Workflow }): JSX.Element {
  const { workflow } = props;
  const trigger = useTriggerRun(workflow.id);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('{}');
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [started, setStarted] = useState<string | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const draft = workflow.status !== 'published';

  const submit = (): void => {
    const parsed = parseJsonObject(text);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    setOpen(false);
    setStarted(null);
    trigger.mutate(
      { input: parsed.value, idempotencyKey: key },
      {
        onSuccess: (res) => {
          setStarted(res.run_id);
          status.current?.focus();
        },
      },
    );
  };

  return (
    <section aria-labelledby="workflow-run-title" className="grid gap-2">
      <h2 id="workflow-run-title">Run</h2>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={draft}
          aria-describedby={draft ? 'workflow-run-draft' : undefined}
          onClick={() => {
            if (trigger.isPending) return;
            setError(null);
            setKey(crypto.randomUUID());
            setOpen(true);
          }}
        >
          {trigger.isPending ? 'Starting...' : 'Run now'}
        </Button>
        {draft && (
          <p id="workflow-run-draft" className="m-0 text-sm text-fg-muted">
            A draft can&apos;t run. Publish it first.
          </p>
        )}
      </div>
      <Started runId={started} text="Run queued." ref={status} />
      {trigger.isError && <ErrorBanner error={trigger.error} />}
      <FormDialog
        open={open}
        title={`Run ${workflow.name} now?`}
        description={`Starts a new run of the version that serves now, with this input. ${SIDE_EFFECTS}`}
        submit="Start run"
        onCancel={() => {
          setOpen(false);
        }}
        onSubmit={submit}
      >
        <JsonField
          id="trigger-input"
          label="Trigger input (a JSON object)"
          value={text}
          error={error}
          onChange={(t) => {
            setText(t);
            setError(null);
          }}
        />
      </FormDialog>
    </section>
  );
}

type InputChoice = 'same' | 'edit';

/** Re-run a finished run (REQ-230): which version, and the same input or an edited one. */
function Rerun(props: { run: Run }): JSX.Element {
  const { run } = props;
  const rerun = useRerun(run.run_id);
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState<'original' | 'current'>('original');
  const [choice, setChoice] = useState<InputChoice>('same');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  const status = useRef<HTMLParagraphElement>(null);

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
    setOpen(false);
    setStarted(null);
    rerun.mutate(
      { version, ...(input === undefined ? {} : { input }) },
      {
        onSuccess: (res) => {
          setStarted(res.run_id);
          status.current?.focus();
        },
      },
    );
  };

  return (
    <>
      <Button
        variant="secondary"
        onClick={() => {
          if (rerun.isPending) return;
          setVersion('original');
          setChoice('same');
          setText(JSON.stringify(run.input, null, 2));
          setError(null);
          setOpen(true);
        }}
      >
        {rerun.isPending ? 'Starting...' : 'Re-run'}
      </Button>
      <Started runId={started} text="Re-run queued." ref={status} />
      {rerun.isError && <ErrorBanner error={rerun.error} />}
      <FormDialog
        open={open}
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

/**
 * The run's actions for a signed-in session (REQ-251), sized to drop into a run header: Cancel
 * while the run can still stop (v1's button and its outcomes, REQ-035), Re-run once it has
 * finished (REQ-230). The cancel part stays mounted after the run ends, so its outcome stays
 * announced beside Re-run. A token tab keeps v1's cancel button alone.
 */
export function RunActions(props: { run: Run }): JSX.Element {
  const { run } = props;
  return (
    <div className="grid justify-items-start gap-2">
      {isTerminal(run.status) && <Rerun run={run} />}
      <CancelRunButton run={run} />
    </div>
  );
}
