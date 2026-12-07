import { useId, useMemo, type JSX } from 'react';
import type { Run } from '@relay/contract';
import { useAnnounceChange } from '../app/announcer.js';
import { latestNews, runStory } from '../narrator/run-story.js';
import { plainText } from '../narrator/narrate.js';

/**
 * The run story (REQ-361): what each step did in one sentence, linked to the step, with the
 * steps still ahead (or never reached) muted. It is also the graph's text alternative. On a live
 * run the newest line is read out as it lands, so a screen reader user hears the run move.
 */
export function RunStory(props: {
  run: Pick<Run, 'run_id' | 'status' | 'definition' | 'steps'>;
  stepHref: (seq: number) => string;
  /** False until the run has been fetched since mount, so cached news isn't read as new. */
  fresh: boolean;
}): JSX.Element {
  const { run, stepHref } = props;
  const id = useId();
  const lines = useMemo(() => runStory(run), [run]);
  const news = latestNews(lines);
  useAnnounceChange(
    `run-story:${run.run_id}`,
    props.fresh && news !== undefined
      ? `${String(news.step_seq)}:${news.state}:${news.text}`
      : undefined,
    () => (news === undefined ? null : `${plainText(news.node_id)}: ${news.text}`),
  );
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="m-0 text-base">
        What happened
      </h2>
      <ol className="m-0 grid list-none gap-1 p-0 text-sm">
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
