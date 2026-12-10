import type { JSX } from 'react';
import { useView, type View } from '../app/view.js';
import { ILLUSTRATION_CAPTIONS, type IllustrationSubject } from '../copy/copy.js';
import { ILLUSTRATION_LAYERS } from './illustration-layers.js';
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
 * as its only hue. Its lines plot themselves once when it mounts, ink then accent, like the
 * Trace mark (ADR-0013, D-2157); cut motion shows it drawn.
 */
export function Illustration(props: { subject: IllustrationSubject }): JSX.Element {
  const view = useView();
  const file = ILLUSTRATIONS[view][props.subject];
  // Only the Simple view has a caption; without one a figure is announced with nothing in it.
  const Frame = view === 'simple' ? 'figure' : 'div';
  return (
    <Frame className="mx-auto mb-3" data-illustration={`${view}/${props.subject}`}>
      <svg
        viewBox="0 0 160 96"
        width="160"
        height="96"
        aria-hidden="true"
        focusable="false"
        className="illustration-draw mx-auto"
      >
        {ILLUSTRATION_LAYERS.map((layer) => (
          <use key={layer.id} href={`${file}#${layer.id}`} className={layer.className} />
        ))}
      </svg>
      {view === 'simple' && (
        <figcaption className="mt-2 text-sm text-fg-muted">
          {ILLUSTRATION_CAPTIONS[props.subject]}
        </figcaption>
      )}
    </Frame>
  );
}
