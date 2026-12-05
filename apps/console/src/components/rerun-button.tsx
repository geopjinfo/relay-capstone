import { useRef, useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RerunPreview, Run } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { getRerunPreview } from '../api/endpoints.js';
import { parseJsonObject } from '../app/json-input.js';
import { queryKeys } from '../hooks/query-keys.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { useRerun } from '../hooks/use-run-actions.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog, JsonField } from './form-dialog.js';
import { RunStarted } from './run-started.js';

type InputChoice = 'same' | 'edit';

function EffectList(props: {
  label: string;
  entries: readonly { node_id: string; step_seq?: number }[];
}): JSX.Element {
  return (
    <div>
      <p className="m-0 font-medium">{props.label}</p>
      <ul aria-label={props.label} className="m-0 list-inside list-disc">
        {props.entries.length === 0 && <li>None</li>}
        {props.entries.map(({ node_id, step_seq }) => (
          <li key={step_seq ?? node_id}>
            {node_id}
            {step_seq === undefined ? '' : ` (step ${String(step_seq)})`}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ImpactPreview({ preview }: { preview: RerunPreview }): JSX.Element {
  return (
    <section className="grid gap-2 text-sm" aria-label="Re-run impact preview">
      <p className="m-0 font-medium">
        May repeat up to {preview.may_repeat_up_to} recorded side effects.
      </p>
      <EffectList label="Already happened" entries={preview.already_happened} />
      <EffectList label="May have happened" entries={preview.may_have_happened} />
      <EffectList label="Could happen" entries={preview.could_happen} />
      {preview.gates.length > 0 && (
        <div>
          <p className="m-0 font-medium">Approval gates</p>
          <ul className="m-0 list-inside list-disc">
            {preview.gates.map(({ node_id }) => (
              <li key={node_id}>{node_id} (Ask again if reached)</li>
            ))}
          </ul>
        </div>
      )}
      <p className="m-0">
        Idempotency keys are per run (<code>{preview.idempotency_key_format}</code>), so a re-run's
        sends are not deduplicated against the original run.
      </p>
      <p className="m-0">
        This preview uses the original run. Editing input or choosing the current version can change
        which steps run and how often.
      </p>
    </section>
  );
}

/**
 * Re-run a finished run (REQ-230, REQ-251): the version (this run's, the default, or the one
 * that serves now) and the same input or an edited one, prefilled with this run's. The choices
 * are kept until a re-run starts, so after a refusal the confirm reopens as it was sent.
 */
export function RerunButton(props: { run: Run }): JSX.Element {
  const { run } = props;
  const rerun = useRerun(run.run_id);
  const [open, setOpen] = useState(false);
  const { client } = useApi();
  const preview = useQuery({
    queryKey: queryKeys.rerunPreview(run.run_id),
    queryFn: ({ signal }) => getRerunPreview(client, run.run_id, signal),
    enabled: open,
    subscribed: open,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const previewSettled = preview.fetchStatus === 'idle';
  const canConfirm = previewSettled && preview.isSuccess;
  const previewFailed = previewSettled && preview.isError;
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
    if (!canConfirm) return;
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
        description="Starts a new run with its own id. Side effects this run made may happen again."
        submitDisabled={!canConfirm}
        submit="Re-run"
        onCancel={() => {
          setOpen(false);
        }}
        onSubmit={submit}
      >
        {!canConfirm && !previewFailed && <p role="status">Loading re-run preview…</p>}
        {previewFailed && <ErrorBanner error={preview.error} />}
        {canConfirm && <ImpactPreview preview={preview.data} />}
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
