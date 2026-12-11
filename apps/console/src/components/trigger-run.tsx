import { useRef, useState, type JSX } from 'react';
import type { SampleSummary, Workflow } from '@relay/contract';
import { hasUnsafeInteger, parseJsonObject, rawMember } from '../app/json-input.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { useRunNowSamples } from '../hooks/use-run-now-samples.js';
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
 * Where the workflow has saved trigger samples, the dialog opens filled from the first one without
 * personal data (else the first) and offers all of them under "Start from" (D-2168); a sample's data is read with a plain call, never
 * cached, since samples copy real inputs.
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
  const samples = useRunNowSamples(workflow.id, open && !draft);
  // The sample the input was last filled from ('' for none), the one being read, and whether
  // the person has picked in Start from or typed: either one stops any automatic fill.
  const [source, setSource] = useState('');
  const [reading, setReading] = useState<SampleSummary | null>(null);
  const [filled, setFilled] = useState<SampleSummary | null>(null);
  const [skipped, setSkipped] = useState<SampleSummary | null>(null);
  const [sampleError, setSampleError] = useState<unknown>(null);
  const typed = useRef(false);
  const chosen = useRef(false);
  const wanted = useRef<string | null>(null);

  const fill = (sample: SampleSummary | null): void => {
    setSampleError(null);
    setSkipped(null);
    setError(null);
    if (sample === null) {
      wanted.current = null;
      setReading(null);
      setFilled(null);
      setSource('');
      setText('{}');
      return;
    }
    wanted.current = sample.id;
    setReading(sample);
    samples.readData(sample.id).then(
      ({ body, data }) => {
        // A newer pick, or typing (which clears `wanted`), wins over a read that comes back late.
        if (wanted.current !== sample.id) return;
        wanted.current = null;
        setReading(null);
        const unsafe = hasUnsafeInteger(data);
        const raw = unsafe && body !== null ? rawMember(body, 'data') : null;
        if (unsafe && raw === null) {
          // Only the rounded object is left: filling it would change what the sample holds.
          setSkipped(sample);
          setSource('');
          return;
        }
        // The text as received keeps integers past 2^53 exact; parse and stringify would round them.
        setText(unsafe && raw !== null ? raw : JSON.stringify(data, null, 2));
        setSource(sample.id);
        setFilled(sample);
      },
      (e: unknown) => {
        if (wanted.current !== sample.id) return;
        wanted.current = null;
        setReading(null);
        setSampleError(e);
      },
    );
  };

  // Opening fills once, while the input is still the untouched `{}` and nothing was picked. The
  // first sample without personal data goes first; the note says when there was none.
  const autoFill = (): void => {
    if (typed.current || chosen.current || source !== '' || text !== '{}') return;
    samples.fetchList().then(
      (list) => {
        const pick = list.find((s) => !s.contains_personal_data) ?? list[0];
        if (pick === undefined || typed.current || chosen.current || wanted.current !== null) {
          return;
        }
        fill(pick);
      },
      // The list's own query shows the error in the dialog.
      () => undefined,
    );
  };

  const filledNote =
    reading !== null
      ? `Reading the sample "${reading.name}"...`
      : skipped !== null
        ? `Not filled from "${skipped.name}": it holds an integer too large to keep exactly. Enter the input yourself, with that number as a string.`
        : filled === null
          ? ''
          : `Filled from the sample "${filled.name}".${
              filled.contains_personal_data
                ? ' It holds personal data: check it before you start a run.'
                : ''
            }`;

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
            setSampleError(null);
            setOpen(true);
            if (!draft) autoFill();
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
        submitDisabled={reading !== null}
        submitHint="Wait for the sample to load."
        onCancel={() => {
          setOpen(false);
        }}
        onSubmit={submit}
      >
        {samples.list.data !== undefined && samples.list.data.length > 0 && (
          <label className="grid gap-1 text-sm">
            Start from
            <select
              value={reading?.id ?? source}
              onChange={(e) => {
                const id = e.currentTarget.value;
                chosen.current = true;
                fill(samples.list.data?.find((s) => s.id === id) ?? null);
              }}
            >
              <option value="">Empty input</option>
              {samples.list.data.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.contains_personal_data ? ' (personal data)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        {samples.list.isError && <ErrorBanner error={samples.list.error} />}
        {/* Always rendered, so a fill that lands later is announced. */}
        <p role="status" className="m-0 text-xs text-fg-muted empty:sr-only">
          {filledNote}
        </p>
        {sampleError !== null && <ErrorBanner error={sampleError} />}
        <JsonField
          id="trigger-input"
          label="Trigger input (a JSON object)"
          value={text}
          error={error}
          onChange={(t) => {
            setText(t);
            typed.current = true;
            // A read still in flight must not land over what was typed.
            wanted.current = null;
            setReading(null);
            setError(null);
          }}
        />
      </FormDialog>
    </section>
  );
}
