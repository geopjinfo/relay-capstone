import { useRef, useState, type JSX } from 'react';
import type { Workflow } from '@relay/contract';
import { parseJsonObject } from '../app/json-input.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { useTriggerRun } from '../hooks/use-run-actions.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog, JsonField } from './form-dialog.js';
import { RunStarted, SIDE_EFFECTS } from './run-started.js';

/**
 * Run now, on a workflow's page for a signed-in session (REQ-251): a confirm with the trigger
 * input as JSON, sent as `POST /workflows/{id}/trigger` with an Idempotency-Key. The key lives
 * until a run is confirmed started: a send that failed (a timeout after the api committed, say)
 * and is sent again with the same input reuses it, so the api answers with the first run rather
 * than start a second; changed input gets a new key, as the api requires. A draft can't run.
 */
export function TriggerRun(props: { workflow: Workflow }): JSX.Element {
  const { workflow } = props;
  const trigger = useTriggerRun(workflow.id);
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [text, setText] = useState('{}');
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  const attempt = useRef<{ key: string; body: string } | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const focus = useFocusRequest(!trigger.isPending);
  const draft = workflow.status !== 'published';

  const submit = (): void => {
    const parsed = parseJsonObject(text);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    const body = JSON.stringify(parsed.value);
    const key = attempt.current?.body === body ? attempt.current.key : crypto.randomUUID();
    attempt.current = { key, body };
    setSubmitted(true);
    setOpen(false);
    setStarted(null);
    trigger.mutate(
      { input: parsed.value, idempotencyKey: key },
      {
        onSuccess: (res) => {
          attempt.current = null;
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
    <section aria-labelledby="workflow-run-title" className="grid gap-2">
      <h2 id="workflow-run-title">Run</h2>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          ref={button}
          disabled={draft || trigger.isPending}
          aria-describedby={draft ? 'workflow-run-draft' : undefined}
          onClick={() => {
            setError(null);
            setSubmitted(false);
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
      <RunStarted runId={started} text="Run queued." ref={status} />
      {trigger.isError && <ErrorBanner error={trigger.error} />}
      <FormDialog
        open={open}
        returnFocus={!submitted}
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
