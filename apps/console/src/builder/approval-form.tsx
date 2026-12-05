import { useId, type JSX } from 'react';
import { Button } from '../components/button.js';
import { showIn, type Unshown } from './approval-context.js';
import type { FieldData } from './step-form.js';
import { templateParts, type TemplatePart } from './template-parts.js';

type RefPart = Extract<TemplatePart, { kind: 'ref' }>;

/** What an approval step's help reads, worked out by the editor (REQ-322). */
export interface ApprovalData {
  /** Values the sensitive steps it guards read that its message doesn't show. */
  readonly unshown: readonly Unshown[];
  /** The step an approval leads to; null when the run ends after it. */
  readonly next: string | null;
  /** False when `next` names no step, which publish refuses. */
  readonly nextExists: boolean;
}

function refPart(raw: string): RefPart | undefined {
  const part = templateParts(raw)[0];
  return part?.kind === 'ref' ? part : undefined;
}

function sampleFor(data: FieldData | undefined, path: string): string | undefined {
  for (const source of data?.sources ?? [])
    for (const field of source.fields) if (field.path === path) return field.sample;
  return undefined;
}

/**
 * Help around an approval's message (REQ-322): what the steps after it act on that the approver
 * can't see yet, the message as the approver will read it, and what each decision does.
 */
export function ApprovalHelp(props: {
  message: string;
  approval: ApprovalData;
  data?: FieldData;
  onMessage: (message: string) => void;
  onLeave: () => void;
}): JSX.Element {
  const { approval, data } = props;
  const id = useId();
  const label = (raw: string): string => {
    const part = refPart(raw);
    return part === undefined || data === undefined ? raw : data.label(part);
  };
  const add = (raws: readonly string[]): void => {
    props.onMessage(showIn(props.message, raws));
    // Each click is its own undo step.
    props.onLeave();
  };
  const parts = templateParts(props.message);
  return (
    <div className="grid gap-3 text-sm">
      {approval.unshown.length > 0 && (
        <section aria-labelledby={`${id}-needs`} className="grid gap-1">
          <h4 id={`${id}-needs`} className="m-0 text-sm">
            What the approver needs to see
          </h4>
          <p className="m-0 text-xs text-fg-muted">
            Steps after this approval act on these values, but the message doesn&apos;t show them,
            so the approver can&apos;t see what they are approving.
          </p>
          <ul className="m-0 grid list-none gap-1 p-0">
            {approval.unshown.map((u) => (
              <li key={u.path} className="flex flex-wrap items-center gap-2">
                <span>{`${label(u.raw)}, used by ${u.stepId}`}</span>
                <Button
                  variant="secondary"
                  className="px-2! py-0.5! text-xs"
                  onClick={() => {
                    add([u.raw]);
                  }}
                >
                  Add to message
                  <span className="sr-only">{`: ${label(u.raw)}`}</span>
                </Button>
              </li>
            ))}
          </ul>
          {approval.unshown.length > 1 && (
            <Button
              variant="secondary"
              className="justify-self-start px-2! py-0.5! text-xs"
              onClick={() => {
                add(approval.unshown.map((u) => u.raw));
              }}
            >
              Add all
            </Button>
          )}
        </section>
      )}
      <details
        onToggle={(e) => {
          if (e.currentTarget.open) data?.onOpen?.();
        }}
      >
        <summary className="cursor-pointer">What the approver sees</summary>
        <section
          aria-label="Approval message preview"
          className="mt-1 rounded-control border bg-subtle p-2 whitespace-pre-wrap break-words"
        >
          {parts.length === 0 ? (
            <span className="text-fg-muted">No message yet.</span>
          ) : (
            parts.map((part, i) => {
              if (part.kind === 'text') return <span key={i}>{part.text}</span>;
              const sample =
                part.ref.kind === 'not_data' ? undefined : sampleFor(data, part.ref.path);
              return sample === undefined ? (
                <span key={i} className="text-fg-muted">{`[${label(part.raw)}]`}</span>
              ) : (
                <span key={i}>{sample}</span>
              );
            })
          )}
        </section>
      </details>
      <section aria-labelledby={`${id}-then`} className="grid gap-1">
        <h4 id={`${id}-then`} className="m-0 text-sm">
          What each decision does
        </h4>
        <ul className="m-0 grid list-none gap-1 p-0">
          <li>
            {approval.next === null
              ? 'Approve: the run ends.'
              : approval.nextExists
                ? `Approve: the run goes on to ${approval.next}.`
                : `Approve: the run goes on to ${approval.next}, a step that doesn't exist yet.`}
          </li>
          <li>Reject: the run stops and ends cancelled. Nothing after this step runs.</li>
        </ul>
      </section>
    </div>
  );
}
