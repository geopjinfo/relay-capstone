import { useState, type JSX, type SyntheticEvent } from 'react';
import type { SavedView } from '../hooks/use-saved-views.js';
import { Button } from './button.js';

/**
 * Saved views as links (REQ-246): each opens the page with the filters it saved, so it works
 * in a new tab too. Saving names the current filters; a name may be up to 40 characters.
 */
export function SavedViews(props: {
  views: readonly SavedView[];
  /** The current filters as a URL query, empty when nothing is filtered. */
  current: string;
  hrefOf: (query: string) => string;
  onSave: (view: SavedView) => void;
  onRemove: (name: string) => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const submit = (e: SyntheticEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const trimmed = name.trim();
    if (trimmed === '' || props.current === '') return;
    props.onSave({ name: trimmed, query: props.current });
    setName('');
  };
  return (
    <section aria-labelledby="saved-views-title" className="grid gap-2">
      <h2 id="saved-views-title" className="m-0 label-caps font-normal text-fg-muted">
        Saved views
      </h2>
      {props.views.length === 0 ? (
        <p className="m-0 text-sm text-fg-muted">None yet. Filter the list, then save it here.</p>
      ) : (
        <ul className="m-0 grid list-none gap-1 p-0">
          {props.views.map((view) => (
            <li key={view.name} className="flex items-center gap-1">
              <a href={props.hrefOf(view.query)} className="min-w-0 flex-1 truncate">
                {view.name}
              </a>
              <Button
                variant="ghost"
                className="px-1! py-0!"
                aria-label={`Delete view ${view.name}`}
                onClick={() => {
                  props.onRemove(view.name);
                }}
              >
                ×
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit} className="flex gap-1">
        <label className="visually-hidden" htmlFor="saved-view-name">
          View name
        </label>
        <input
          id="saved-view-name"
          value={name}
          maxLength={40}
          placeholder="Name this view"
          // A text input's intrinsic width is 20 characters, which pushed Save past a 13 rem
          // facet column (#662); flex-1 sizes it instead.
          size={1}
          disabled={props.current === ''}
          onChange={(e) => {
            setName(e.currentTarget.value);
          }}
          className="min-w-0 flex-1"
        />
        <Button
          type="submit"
          variant="secondary"
          disabled={props.current === '' || name.trim() === ''}
        >
          Save
        </Button>
      </form>
    </section>
  );
}
