import { Popover } from '@base-ui/react/popover';
import type { JSX } from 'react';
import { useView } from '../app/view.js';
import { glossaryEntry, type GlossaryEntry } from '../copy/copy.js';

/** A term's sentence, its example and, in the Developer view, the developer term. */
export function ConceptText(props: { entry: GlossaryEntry }): JSX.Element {
  const view = useView();
  const { entry } = props;
  return (
    <>
      <p className="m-0">{entry.plain}</p>
      <p className="m-0 mt-1 text-fg-muted">For example: {entry.example}</p>
      {view === 'developer' && entry.developer !== undefined && (
        <p className="m-0 mt-1 text-fg-muted">
          In the API: <code className="font-mono">{entry.developer}</code>
        </p>
      )}
    </>
  );
}

/**
 * A "?" beside a heading that explains the concept in place (REQ-364), from the glossary so the
 * words match the empty states and the Help menu's glossary. It opens on click or Enter, not
 * hover, so it works the same by keyboard and touch.
 */
export function ConceptHelp(props: { term: string }): JSX.Element {
  const entry = glossaryEntry(props.term);
  return (
    <Popover.Root>
      <Popover.Trigger
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-control border border-border-strong bg-surface text-xs text-fg-muted hover:bg-hover"
      >
        <span aria-hidden="true">?</span>
        <span className="visually-hidden">{`What is “${entry.term}”?`}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={4} className="z-20">
          <Popover.Popup className="max-w-80 rounded-control border border-border-strong bg-surface p-3 text-sm shadow-popover">
            <Popover.Title className="m-0 mb-1 text-sm font-semibold">{entry.term}</Popover.Title>
            <ConceptText entry={entry} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
