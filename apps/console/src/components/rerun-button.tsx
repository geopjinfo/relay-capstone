import { useRef, useState, type JSX } from 'react';
import type { RerunPreview, Run } from '@relay/contract';
import { parseJsonObject } from '../app/json-input.js';
import { useView } from '../app/view.js';
import { useFocusRequest } from '../hooks/use-focus-request.js';
import { useRerun, useRerunPreview } from '../hooks/use-run-actions.js';
import { Button } from './button.js';
import { ErrorBanner } from './error-banner.js';
import { FormDialog, JsonField } from './form-dialog.js';
import { RunStarted } from './run-started.js';
import { plural } from '../app/format.js';

type InputChoice = 'same' | 'edit';

type Effect = NonNullable<RerunPreview['effects']>[number];

// Within one run, what the target does with a repeated key (REQ-480).
const WITHIN_RUN: Readonly<Record<Effect['support'], string>> = {
  honoured: 'within one run, sent once',
  not_honoured: 'within one run, may repeat',
  unknown: 'within one run, not known',
};

/** The integration guide's check-before-send pattern, the fix for a send that must not repeat. */
const CHECK_BEFORE_SEND =
  'https://github.com/geopjinfo/relay-capstone/blob/main/docs/integrations.md#6-re-run-without-repeating-a-send';

function EffectList(props: {
  label: string;
  entries: readonly { node_id: string; step_seq?: number }[];
  effects: ReadonlyMap<string, Effect>;
}): JSX.Element {
  return (
    <div>
      <p className="m-0 font-medium">{props.label}</p>
      <ul aria-label={props.label} className="m-0 list-inside list-disc">
        {props.entries.length === 0 && <li>None</li>}
        {props.entries.map(({ node_id, step_seq }) => {
          const effect = props.effects.get(node_id);
          return (
            <li key={step_seq ?? node_id}>
              {node_id}
              {step_seq === undefined ? '' : ` (step ${String(step_seq)})`}
              {effect !== undefined && (
                <span data-idempotency={effect.support}>
                  {`: may repeat on a re-run (${WITHIN_RUN[effect.support]})`}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const SENT = (n: number): string => plural(n, 'message or request', 'messages or requests');

/**
 * The preview's lead, agreeing with the acknowledgement below it: recorded sends when there are
 * some, else the side effects that could still happen, else that nothing would repeat.
 */
export function impactHeadline(preview: RerunPreview, simple = false): string {
  const sends = preview.may_repeat_up_to;
  const listed = preview.effects?.length ?? 0;
  // The Simple view says what a send is instead of "side effect" and "recorded send" (#786).
  if (simple) {
    if (sends > 0) return `This run already sent ${SENT(sends)}. A re-run may send them again.`;
    if (listed > 0) {
      return `This run sent nothing yet. ${plural(listed, 'step')} listed below could still send something or make a change on a re-run.`;
    }
    return 'Nothing this run did would happen again.';
  }
  if (sends > 0) return `May repeat up to ${plural(sends, 'recorded send', 'recorded sends')}.`;
  if (listed > 0) {
    return `This run recorded no sends yet. ${plural(listed, 'side effect', 'side effects')} listed below could still happen on a re-run.`;
  }
  return 'No recorded side effects would repeat.';
}

function ImpactPreview({ preview }: { preview: RerunPreview }): JSX.Element {
  const effects = new Map((preview.effects ?? []).map((e) => [e.node_id, e]));
  const simple = useView() === 'simple';
  return (
    <section className="grid gap-2 text-sm" aria-label="Re-run impact preview">
      <p className="m-0 font-medium">{impactHeadline(preview, simple)}</p>
      <EffectList label="Already happened" entries={preview.already_happened} effects={effects} />
      <EffectList label="May have happened" entries={preview.may_have_happened} effects={effects} />
      <EffectList label="Could happen" entries={preview.could_happen} effects={effects} />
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
      {!simple && (
        <p className="m-0">
          Idempotency keys are per run (<code>{preview.idempotency_key_format}</code>), so a
          re-run's sends are not deduplicated against the original run. Even a target that dedupes
          sees new keys.
        </p>
      )}
      {preview.acknowledgement_required === true && (
        <p className="m-0">
          To make a send safe to repeat, have the workflow{' '}
          <a href={CHECK_BEFORE_SEND} target="_blank" rel="noreferrer">
            check before it sends (opens in a new tab)
          </a>
          .
        </p>
      )}
      <p className="m-0">
        This preview uses the original run. Editing input or choosing the current version can change
        which steps run and how often.
      </p>
    </section>
  );
}

/** Names how many listed side effects may repeat, and how many of them were recorded sends. */
function ackLabel(preview: RerunPreview, simple: boolean): string {
  const listed = preview.effects?.length ?? 0;
  const sends = preview.may_repeat_up_to;
  if (simple) {
    const sent = sends > 0 ? `, including ${SENT(sends)} already sent` : '';
    return `Re-run anyway: ${plural(listed, 'step')} listed above may send something or make a change again${sent}.`;
  }
  const effects = `${String(listed)} side ${listed === 1 ? 'effect' : 'effects'}`;
  const recorded =
    sends > 0 ? `, up to ${String(sends)} recorded ${sends === 1 ? 'send' : 'sends'}` : '';
  return `Re-run anyway: ${effects} listed above may happen again${recorded}.`;
}

/**
 * Re-run a finished run (REQ-230, REQ-251): the version (this run's, the default, or the one
 * that serves now) and the same input or an edited one, prefilled with this run's. The choices
 * are kept until a re-run starts, so after a refusal the confirm reopens as it was sent.
 */
export function RerunButton(props: { run: Run }): JSX.Element {
  const { run } = props;
  const rerun = useRerun(run.run_id);
  const simple = useView() === 'simple';
  const [open, setOpen] = useState(false);
  const preview = useRerunPreview(run.run_id, open);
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
  const [acknowledged, setAcknowledged] = useState(false);
  // An api from before REQ-482 sends no flag, and asks for no acknowledgement.
  const needsAck = canConfirm && preview.data.acknowledgement_required === true;
  const status = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const focus = useFocusRequest(!rerun.isPending);

  const submit = (): void => {
    if (!canConfirm || (needsAck && !acknowledged)) return;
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
      {
        version,
        ...(input === undefined ? {} : { input }),
        ...(needsAck ? { acknowledge_repeats: true as const } : {}),
      },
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
          setAcknowledged(false);
          setOpen(true);
        }}
      >
        {rerun.isPending ? 'Starting...' : 'Re-run'}
      </Button>
      <RunStarted
        runId={started}
        text="Re-run started as a new run. This page still shows the original run."
        ref={status}
        prominent
      />
      {rerun.isError && <ErrorBanner error={rerun.error} />}
      <FormDialog
        open={open}
        returnFocus={!submitted}
        title={simple ? 'Re-run this run?' : `Re-run ${run.run_id}?`}
        description={
          simple
            ? 'Starts a new run. Messages and requests this run sent may be sent again.'
            : 'Starts a new run with its own id. Side effects this run made may happen again.'
        }
        submitDisabled={!canConfirm || (needsAck && !acknowledged)}
        submitHint={
          needsAck && !acknowledged ? 'Tick "Re-run anyway" above to turn on Re-run.' : undefined
        }
        submit="Re-run"
        onCancel={() => {
          setOpen(false);
        }}
        onSubmit={submit}
      >
        {!canConfirm && !previewFailed && <p role="status">Loading re-run preview…</p>}
        {previewFailed && <ErrorBanner error={preview.error} />}
        {canConfirm && <ImpactPreview preview={preview.data} />}
        {needsAck && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => {
                setAcknowledged(e.currentTarget.checked);
              }}
            />
            {ackLabel(preview.data, simple)}
          </label>
        )}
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
