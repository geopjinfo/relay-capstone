import { useId, type JSX } from 'react';
import type { StoryLine } from '../narrator/run-story.js';
import { plainText } from '@relay/contract/narrate';

/**
 * The run story (REQ-361): what each step did in one sentence, linked to the step, with the
 * steps still ahead (or never reached) muted. The page builds the lines, since its one
 * announcement says the newest line and the run's status together.
 */
export function RunStory(props: {
  lines: readonly StoryLine[];
  stepHref: (seq: number) => string;
}): JSX.Element {
  const { lines, stepHref } = props;
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="m-0 text-base">
        What happened
      </h2>
      {/* list-none drops the list role in Safari, so it is put back. */}
      <ol role="list" className="m-0 grid list-none gap-1 p-0 text-sm">
        {lines.map((l) => {
          const muted = l.state === 'ahead' || l.state === 'skipped';
          return (
            <li
              key={l.step_seq === null ? `node:${l.node_id}` : `step:${String(l.step_seq)}`}
              className={muted ? 'text-fg-muted' : ''}
              data-state={l.state}
            >
              {l.step_seq === null ? (
                <code className="font-mono text-xs">{plainText(l.node_id)}</code>
              ) : (
                <a href={stepHref(l.step_seq)} className="font-mono text-xs">
                  {plainText(l.node_id)}
                  {/* A loop runs a step more than once; the number tells the links apart. */}
                  <span className="sr-only">{`, step ${String(l.step_seq)}`}</span>
                </a>
              )}{' '}
              {l.text}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
