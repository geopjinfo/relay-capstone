import { useId, useState, type JSX } from 'react';
import type { BuilderPresence } from '@relay/contract';
import { Button } from '../components/button.js';

/** Two letters for an avatar: an email's first letters before the @, else the label's. */
export function initialsOf(label: string): string {
  const name = label.replace(/^API key /, '').split('@')[0] ?? label;
  const parts = name.split(/[\s._-]+/).filter((p) => p !== '');
  const letters =
    parts.length > 1 ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}` : name.slice(0, 2);
  return letters.toUpperCase();
}

/**
 * Who else has this builder open, and the soft edit lock (REQ-330). A second editor sees who
 * holds the lock and can take it over; nothing here stops a save.
 */
export function PresenceBar(props: {
  readonly enabled: boolean;
  readonly presence: BuilderPresence | null;
  /** False for a viewer the api won't give the lock to; it sees the warning without the button. */
  readonly mayEdit: boolean;
  readonly onTakeOver: () => void;
}): JSX.Element | null {
  const { presence } = props;
  // A take-over is reported on one answer only, so the notice stays until the lock comes back.
  const [takenBy, setTakenBy] = useState<string | null>(null);
  const lock = presence?.lock ?? null;
  const theirs = lock !== null && !lock.yours ? lock.label : null;
  const [seen, setSeen] = useState(presence);
  if (seen !== presence) {
    setSeen(presence);
    if (presence?.taken_from_you === true && theirs !== null) setTakenBy(theirs);
    // Back to the caller, ended, or passed on to someone else: the old notice no longer holds.
    else if (theirs !== takenBy) setTakenBy(null);
  }
  const labelId = useId();
  if (!props.enabled) return null;
  const others = presence?.viewers.filter((v) => !v.you) ?? [];
  return (
    <div className="grid gap-2">
      {others.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span id={labelId}>Also here:</span>
          <ul aria-labelledby={labelId} className="m-0 flex list-none flex-wrap gap-2 p-0">
            {others.map((v, i) => (
              <li key={`${String(i)}:${v.label}`} className="flex items-center gap-1">
                <span
                  aria-hidden="true"
                  title={v.label}
                  className="inline-grid h-6 w-6 place-items-center rounded-full border border-border-strong text-xs font-semibold"
                >
                  {initialsOf(v.label)}
                </span>
                <span>
                  {v.label}
                  {v.editing ? ' (editing)' : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* Always there and displayed while the flag is on, so a warning that arrives is announced. */}
      <div aria-live="polite">
        {theirs !== null && (
          <div className="flex flex-wrap items-center gap-2 rounded border border-warning-solid bg-warning-subtle p-2 text-sm text-warning-text">
            <p className="m-0">
              {takenBy !== null
                ? `${takenBy} took over editing. Your changes still save, but they may overwrite theirs.`
                : `${theirs} is editing this workflow. Changes you make now may overwrite theirs.`}
            </p>
            {props.mayEdit && (
              <Button type="button" variant="secondary" onClick={props.onTakeOver}>
                Take over editing
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
