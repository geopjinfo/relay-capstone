import type { JSX } from 'react';
import { useView, type View } from '../app/view.js';
import { ILLUSTRATION_CAPTIONS, type IllustrationSubject } from '../copy/copy.js';
import devApprovals from '../illustrations/developer/approvals.svg';
import devRuns from '../illustrations/developer/runs.svg';
import devWorkflows from '../illustrations/developer/workflows.svg';
import simpleApprovals from '../illustrations/simple/approvals.svg';
import simpleRuns from '../illustrations/simple/runs.svg';
import simpleWorkflows from '../illustrations/simple/workflows.svg';

export const ILLUSTRATIONS: Readonly<Record<View, Readonly<Record<IllustrationSubject, string>>>> =
  {
    developer: { workflows: devWorkflows, runs: devRuns, approvals: devApprovals },
    simple: { workflows: simpleWorkflows, runs: simpleRuns, approvals: simpleApprovals },
  };

/**
 * An empty state's drawing (REQ-306). Each file holds an `ink` and an `accent` layer drawn in
 * `currentColor`; `<use>` passes the colour in, so one file follows the theme with the accent
 * as its only hue. Nothing moves: a drawing that confirms no action has no motion (ADR-0005 rule 1).
 */
export function Illustration(props: { subject: IllustrationSubject }): JSX.Element {
  const view = useView();
  const file = ILLUSTRATIONS[view][props.subject];
  return (
    <figure className="mx-auto mb-3" data-illustration={`${view}/${props.subject}`}>
      <svg
        viewBox="0 0 160 96"
        width="160"
        height="96"
        aria-hidden="true"
        focusable="false"
        className="mx-auto"
      >
        <use href={`${file}#ink`} className="text-border-strong" />
        <use href={`${file}#accent`} className="text-accent" />
      </svg>
      {view === 'simple' && (
        <figcaption className="mt-2 text-sm text-fg-muted">
          {ILLUSTRATION_CAPTIONS[props.subject]}
        </figcaption>
      )}
    </figure>
  );
}
