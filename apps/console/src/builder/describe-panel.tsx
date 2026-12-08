import { useId, useState, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { useDescribeDraft, type Described, type DescribeOutcome } from './use-describe.js';
import type { Checks } from './use-validation.js';

const SMALL = 'justify-self-start px-2! py-0.5! text-xs';
// The contract's COMPILE_DESCRIPTION_MAX; the console imports contract types only.
const DESCRIPTION_MAX = 4_000;

type Outcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy' }
  | Exclude<DescribeOutcome, { kind: 'drafted' }>;

/**
 * "Describe it" (REQ-562): a plain-English description becomes the builder draft on the server,
 * never the workflow. The editor then shows it for Keep or Discard.
 */
export function DescribePanel(props: {
  workflowId: string;
  current: WorkflowDefinition;
  onDrafted: (described: Described) => void;
}): JSX.Element {
  const fieldId = useId();
  const [text, setText] = useState('');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const busy = outcome.kind === 'busy';
  const blank = text.trim() === '';

  const describe = useDescribeDraft(props.workflowId);

  const draft = async () => {
    if (busy || blank) return;
    setOutcome({ kind: 'busy' });
    const res = await describe(text.trim(), props.current);
    if (res.kind === 'drafted') {
      props.onDrafted(res.described);
      setOutcome({ kind: 'idle' });
    } else {
      setOutcome(res);
    }
  };

  return (
    <section aria-labelledby={`${fieldId}-h`} className="grid gap-2 rounded-control border p-3">
      <h2 id={`${fieldId}-h`} className="m-0 text-base">
        Describe it
      </h2>
      <label htmlFor={fieldId} className="grid gap-1 text-sm">
        What should this workflow do?
        <textarea
          id={fieldId}
          rows={3}
          maxLength={DESCRIPTION_MAX}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
          className="rounded-control border px-2 py-1 text-sm"
        />
      </label>
      <p className="m-0 text-xs text-fg-muted">
        The draft replaces what the editor shows until you keep or discard it. Nothing runs, and the
        workflow doesn't change until you keep it.
      </p>
      {/* Never disabled: a button disabled under focus drops focus to the page. */}
      <Button
        className={SMALL}
        aria-disabled={busy || blank}
        onClick={() => {
          void draft();
        }}
      >
        {busy ? 'Drafting…' : 'Draft it'}
      </Button>
      <div role="status" className="m-0 text-sm">
        {busy && 'Drafting from your description. This can take a minute.'}
        {outcome.kind === 'refused' && (
          <>
            <p className="m-0">{`Not drafted: ${outcome.reason}`}</p>
            {outcome.missing.length > 0 && (
              <p className="m-0 text-fg-muted">{`Missing: ${outcome.missing.join(', ')}.`}</p>
            )}
          </>
        )}
        {outcome.kind === 'unreadable' && (
          <p className="m-0 text-danger-text">{`The draft couldn't be shown: ${outcome.message}`}</p>
        )}
      </div>
      {outcome.kind === 'failed' && <ErrorBanner error={outcome.error} />}
    </section>
  );
}

/** Counts from the builder's own checks, said in words. */
export function checkSummary(checks: Checks, shown: WorkflowDefinition): string {
  if (checks.status === 'unavailable') return 'Checks are not available on this server.';
  if (checks.status === 'failed') return "The checks couldn't run.";
  if (checks.checked !== shown) return 'Checking the draft…';
  const errors = checks.issues.filter((i) => i.severity === 'error').length;
  const warnings = checks.issues.filter((i) => i.severity === 'warning').length;
  if (errors === 0 && warnings === 0) return 'Checks: ready to publish, no problems found.';
  const part = (n: number, word: string) => `${String(n)} ${word}${n === 1 ? '' : 's'}`;
  return `Checks: ${part(errors, 'problem')} to fix before publishing, ${part(warnings, 'warning')}.`;
}

/** The review bar for a described draft: what came back, the checks, then Keep or Discard. */
export function DescribeReview(props: {
  described: Described;
  shown: WorkflowDefinition;
  checks: Checks;
  busy: 'keep' | 'discard' | null;
  error: unknown;
  onKeep: () => void;
  onDiscard: () => void;
}): JSX.Element {
  const { described: d } = props;
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-2 rounded-control border border-primary p-3"
    >
      <h2 id={headingId} className="m-0 text-base">
        Drafted from your description
      </h2>
      <p className="m-0 text-sm">{d.explanation}</p>
      {d.recorded !== null && <p className="m-0 text-xs text-fg-muted">{d.recorded}</p>}
      {d.warnings.length > 0 && (
        <ul className="m-0 grid gap-1 pl-5 text-sm">
          {d.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <p className="m-0 text-sm">{checkSummary(props.checks, props.shown)}</p>
      <p className="m-0 text-xs text-fg-muted">
        {d.commitUnpublishes
          ? 'Keeping it saves it as the workflow, which goes back to draft until you publish again.'
          : 'Keeping it saves it as the workflow; publish when it is ready.'}
        {props.shown !== d.drafted && ' Your changes since the draft are kept with it.'}
        {' Discard puts back what the editor showed before.'}
      </p>
      <div className="flex flex-wrap gap-1">
        <Button className={SMALL} aria-disabled={props.busy !== null} onClick={props.onKeep}>
          {props.busy === 'keep' ? 'Keeping…' : 'Keep'}
        </Button>
        <Button
          variant="secondary"
          className={SMALL}
          aria-disabled={props.busy !== null}
          onClick={props.onDiscard}
        >
          {props.busy === 'discard' ? 'Discarding…' : 'Discard'}
        </Button>
      </div>
      {props.error !== null && <ErrorBanner error={props.error} />}
    </section>
  );
}
