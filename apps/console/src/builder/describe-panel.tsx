import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import {
  LATE_SAVE_WINDOW_MS,
  mightStillSave,
  useDescribeDraft,
  useWaitingDraft,
  type Described,
  type DescribeOutcome,
  type Drafted,
} from './use-describe.js';
import type { DraftedHandoff } from './drafted-steps.js';
import type { Checks } from './use-validation.js';

const SMALL = 'justify-self-start px-2! py-0.5! text-xs';
// The contract's COMPILE_DESCRIPTION_MAX; the console imports contract types only.
const DESCRIPTION_MAX = 4_000;

type Outcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'discarded' }
  | Exclude<DescribeOutcome, { kind: 'drafted' }>;

/**
 * "Describe it" (REQ-562): a plain-English description becomes the builder draft on the server,
 * never the workflow. The editor then shows it for Keep or Discard.
 */
export function DescribePanel(props: {
  workflowId: string;
  current: WorkflowDefinition;
  /** `earlier` is true for a draft saved before, reviewed now rather than just drafted. */
  onDrafted: (drafted: Drafted, earlier: boolean) => void;
}): JSX.Element {
  const fieldId = useId();
  const [text, setText] = useState('');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const busy = outcome.kind === 'busy';
  const blank = text.trim() === '';

  const describe = useDescribeDraft(props.workflowId);
  // A save can land after its request failed (#1345), so the draft is read again for a while.
  const [watching, setWatching] = useState(false);
  useEffect(() => {
    if (!watching) return;
    const done = setTimeout(() => {
      setWatching(false);
    }, LATE_SAVE_WINDOW_MS);
    return () => {
      clearTimeout(done);
    };
  }, [watching]);
  const waitingDraft = useWaitingDraft(props.workflowId, true, watching);
  const settle = (res: DescribeOutcome, earlier = false) => {
    setWatching(res.kind === 'failed' && mightStillSave(res.error));
    if (res.kind === 'drafted') {
      props.onDrafted(res.drafted, earlier);
      setOutcome({ kind: 'idle' });
    } else {
      setOutcome(res);
    }
  };

  const draft = async () => {
    if (busy) return;
    if (blank) {
      setOutcome({ kind: 'empty' });
      return;
    }
    setOutcome({ kind: 'busy' });
    // The editor stays usable meanwhile; it compares with what it shows when the draft arrives.
    settle(await describe(text.trim(), props.current));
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
      {waitingDraft.waiting && !busy && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <p className="m-0">A draft saved earlier is waiting to be kept or discarded.</p>
          <Button
            variant="secondary"
            className={SMALL}
            onClick={() => {
              settle(waitingDraft.review(props.current), true);
            }}
          >
            Review it
          </Button>
          <Button
            variant="secondary"
            className={SMALL}
            onClick={() => {
              void waitingDraft.discard().then((res) => {
                setOutcome(res ?? { kind: 'discarded' });
              });
            }}
          >
            Discard it
          </Button>
        </div>
      )}
      {/* A new draft would replace the waiting one unseen, so it is reviewed or discarded first. */}
      {waitingDraft.waiting && !busy ? (
        <p className="m-0 text-xs text-fg-muted">
          Review or discard the waiting draft to draft a new one.
        </p>
      ) : (
        // Never disabled: a button disabled under focus drops focus to the page.
        <Button
          className={SMALL}
          aria-disabled={busy}
          onClick={() => {
            void draft();
          }}
        >
          {busy ? 'Drafting…' : 'Draft it'}
        </Button>
      )}
      <div role="status" className="m-0 text-sm">
        {busy && 'Drafting from your description. This can take a minute.'}
        {outcome.kind === 'empty' && 'Write what the workflow should do first.'}
        {outcome.kind === 'discarded' && 'The saved draft was discarded.'}
        {outcome.kind === 'refused' && (
          <>
            <p className="m-0">{`Not drafted: ${outcome.reason}`}</p>
            {outcome.missing.length > 0 && (
              <p className="m-0 text-fg-muted">{`Missing: ${outcome.missing.join(', ')}.`}</p>
            )}
            {outcome.recorded !== null && (
              <p className="m-0 text-xs text-fg-muted">{outcome.recorded}</p>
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
  // The panel and its button are gone once a draft arrives; focus they held moves here instead,
  // but focus the person put elsewhere meanwhile stays where it is.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const at = document.activeElement;
    if (at === null || at === document.body) heading.current?.focus();
  }, []);
  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-2 rounded-control border border-primary p-3"
    >
      <h2 id={headingId} ref={heading} tabIndex={-1} className="m-0 text-base">
        Drafted from your description
      </h2>
      <p className="m-0 text-sm">{d.explanation}</p>
      {d.recorded !== null && <p className="m-0 text-xs text-fg-muted">{d.recorded}</p>}
      {d.warnings.length > 0 && (
        <ul className="m-0 grid gap-1 pl-5 text-sm">
          {d.warnings.map((w, i) => (
            <li key={`${String(i)}:${w}`}>{w}</li>
          ))}
        </ul>
      )}
      <Questions questions={d.questions} />
      <p className="m-0 text-sm">{checkSummary(props.checks, props.shown)}</p>
      <p className="m-0 text-xs text-fg-muted">
        {d.commitUnpublishes
          ? 'Keeping it saves it as the workflow, which goes back to draft until you publish again.'
          : 'Keeping it saves it as the workflow; publish when it is ready.'}
        {props.shown !== d.drafted && ' Your changes since the draft are kept with it.'}
        {
          ' Discard puts back what the editor showed before the draft arrived, and drops any change made since.'
        }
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

/**
 * The note on a workflow the describe page just drafted (REQ-328): what the compiler said, what
 * it assumed, and that nothing runs until it is published.
 */
export function DraftedNote(props: {
  handoff: DraftedHandoff;
  onDismiss: () => void;
}): JSX.Element {
  const { handoff: h } = props;
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-2 rounded-control border border-primary p-3"
    >
      <h2 id={headingId} className="m-0 text-base">
        Drafted from your description
      </h2>
      <p className="m-0 text-sm">{h.explanation}</p>
      {h.recorded !== null && <p className="m-0 text-xs text-fg-muted">{h.recorded}</p>}
      {h.warnings.length > 0 && (
        <>
          <h3 className="m-0 text-sm">What it assumed</h3>
          <ul className="m-0 grid gap-1 pl-5 text-sm">
            {h.warnings.map((w, i) => (
              <li key={`${String(i)}:${w}`}>{w}</li>
            ))}
          </ul>
        </>
      )}
      <Questions questions={h.questions} />
      <p className="m-0 text-sm">
        Not published. Nothing runs until you publish it. Steps marked AI drafted are as the
        compiler wrote them; editing a step removes its mark.
      </p>
      <Button variant="secondary" className={SMALL} onClick={props.onDismiss}>
        Got it
      </Button>
    </section>
  );
}

/** The compiler's open questions (REQ-328): it picked an answer for each; the person checks them. */
function Questions(props: { questions: readonly string[] }): JSX.Element | null {
  if (props.questions.length === 0) return null;
  return (
    <>
      <h3 className="m-0 text-sm">Questions to check</h3>
      <p className="m-0 text-xs text-fg-muted">
        The draft picks an answer for each; change the steps if it picked wrong.
      </p>
      <ul className="m-0 grid gap-1 pl-5 text-sm">
        {props.questions.map((q, i) => (
          <li key={`${String(i)}:${q}`}>{q}</li>
        ))}
      </ul>
    </>
  );
}
