import type { JSX } from 'react';
import { useAnnounce } from '../app/announcer.js';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import {
  GETTING_STARTED_ITEMS,
  hideGettingStarted,
  useGettingStartedPrefs,
  type GettingStartedItem,
} from '../getting-started/checklist.js';
import { useGettingStarted, type ItemState } from '../hooks/use-getting-started.js';

const COPY: Readonly<Record<GettingStartedItem, { label: string; hint: string; href: string }>> = {
  open_builder: {
    label: 'Open a workflow in the builder',
    hint: 'Pick a workflow and open its builder to see and change its steps.',
    href: hrefFor({ name: 'workflows' }),
  },
  start_run: {
    label: 'Start a run',
    hint: 'Run a published workflow by hand or through its webhook.',
    href: hrefFor({ name: 'workflows' }),
  },
  decide_approval: {
    label: 'Approve or reject a step',
    hint: 'A run that reaches an approval step waits in the inbox for a decision.',
    href: hrefFor({ name: 'approvals' }),
  },
  see_sample_run: {
    label: 'Watch a sample run',
    hint: 'A recorded run played step by step. It starts nothing in your workspace.',
    href: hrefFor({ name: 'sample_run' }),
  },
};

const MARK: Readonly<Record<ItemState, { glyph: string; spoken: string }>> = {
  done: { glyph: '✓', spoken: 'Done:' },
  todo: { glyph: '○', spoken: 'To do:' },
  unknown: { glyph: '…', spoken: 'Checking:' },
};

/**
 * The overview's getting-started list (REQ-365). Hidden by its own button and shown again from
 * the Help menu; while hidden it reads nothing, so a dismissed list costs no requests.
 */
export function GettingStartedPanel(props: { onHidden: () => void }): JSX.Element | null {
  const { dismissed } = useGettingStartedPrefs();
  if (dismissed) return null;
  return <Checklist onHidden={props.onHidden} />;
}

function Checklist(props: { onHidden: () => void }): JSX.Element {
  const { items, done, total } = useGettingStarted();
  const announce = useAnnounce();
  return (
    <section
      aria-labelledby="getting-started-title"
      className="grid gap-2 rounded-control border border-border bg-surface p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="getting-started-title" className="m-0 text-base">
          Getting started
        </h2>
        <Button
          variant="ghost"
          onClick={() => {
            hideGettingStarted();
            // The focused button is gone; the page's heading takes focus so Tab carries on here.
            props.onHidden();
            announce(
              'getting-started',
              'Getting started hidden. Open it again from the Help menu.',
            );
          }}
        >
          Hide
        </Button>
      </div>
      <p className="m-0 text-sm text-fg-muted">
        {done === total
          ? 'All done. Hide this list whenever you like.'
          : `${String(done)} of ${String(total)} done. Each item checks itself off as you use Relay.`}
      </p>
      <ol className="m-0 grid list-none gap-2 p-0">
        {GETTING_STARTED_ITEMS.map((id) => {
          const mark = MARK[items[id]];
          const copy = COPY[id];
          return (
            <li key={id} data-state={items[id]} className="grid grid-cols-[1.25rem_1fr] gap-x-2">
              <span aria-hidden="true" className="text-fg-muted">
                {mark.glyph}
              </span>
              <span>
                <span className="visually-hidden">{`${mark.spoken} `}</span>
                <a href={copy.href}>{copy.label}</a>
              </span>
              <span className="col-start-2 text-sm text-fg-muted">{copy.hint}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
