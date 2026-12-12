import { useLayoutEffect, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import { useAnnounce } from '../app/announcer.js';
import type { SavedView } from '../hooks/use-saved-views.js';
import { Button } from './button.js';
import { ArrowDown, ArrowUp, GripVertical, ICON, X } from './icons.js';

type Direction = 'up' | 'down';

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
  /** Puts a view at a new place in the list (REQ-358). */
  onMove: (name: string, index: number) => void;
}): JSX.Element {
  const { views, onMove } = props;
  const [name, setName] = useState('');
  // The view being dragged, and the view under the pointer, by name so a list that changes
  // mid-drag (a save, another tab) keeps the line and the drop on the same view (#714).
  const [drag, setDrag] = useState<Drag | null>(null);
  // The last view moved or sent back, so it settles or snaps back once. `again` flips on each
  // landing, so a second move before the first tint ends restarts it.
  const [landed, setLanded] = useState<{
    name: string;
    how: 'settle' | 'snap-back';
    again: boolean;
  } | null>(null);
  // Counted outside `landed`, which a lift or a finished tint resets, so the flip survives both.
  const landings = useRef(0);
  const land = (view: string, how: 'settle' | 'snap-back'): void => {
    landings.current += 1;
    setLanded({ name: view, how, again: landings.current % 2 === 0 });
  };
  const dropped = useRef(false);
  const announce = useAnnounce();
  // Each move answers the person's own action, so none waits behind the last one's gap.
  const say = (text: string): void => {
    announce('saved-view-move', text, { now: true });
  };
  // Keyed by name, the moved row's button is a new place in the DOM; focus follows it there.
  const refocus = useRef<{ name: string; dir: Direction } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  // Before paint, so a screen reader never lands on the page body between the two.
  useLayoutEffect(() => {
    const want = refocus.current;
    if (want === null) return;
    refocus.current = null;
    list.current
      ?.querySelector<HTMLElement>(
        `[data-view="${CSS.escape(want.name)}"] [data-move="${want.dir}"]`,
      )
      ?.focus();
  }, [views]);

  const row: RowHandlers = {
    start(view) {
      dropped.current = false;
      setLanded(null);
      setDrag({ name: view, over: null });
    },
    over(view) {
      if (drag !== null && drag.over !== view) setDrag({ name: drag.name, over: view });
    },
    drop(index) {
      if (drag === null) return;
      const from = views.findIndex((v) => v.name === drag.name);
      // A view another tab removed mid-drag has nothing to move; dragend snaps it back.
      if (from === index || from === -1 || index === -1) return;
      dropped.current = true;
      // Firefox may not fire dragend on a row the move took out of the DOM, so the lift ends here.
      setDrag(null);
      moveTo(drag.name, index);
    },
    end() {
      if (drag !== null && !dropped.current) {
        land(drag.name, 'snap-back');
        say(`View ${drag.name} not moved.`);
      }
      setDrag(null);
    },
    step(view, index, dir) {
      refocus.current = { name: view, dir };
      moveTo(view, dir === 'up' ? index - 1 : index + 1);
    },
    settled() {
      setLanded(null);
    },
    remove(view) {
      props.onRemove(view);
    },
  };

  const dragFrom = drag === null ? -1 : views.findIndex((v) => v.name === drag.name);
  // A view another tab took away mid-drag, dragged or under the pointer, leaves nothing to drop.
  const over =
    drag !== null && dragFrom !== -1 && views.some((v) => v.name === drag.over) ? drag.over : null;
  const moveTo = (view: string, index: number): void => {
    const to = Math.max(0, Math.min(index, views.length - 1));
    onMove(view, to);
    land(view, 'settle');
    say(`Moved view ${view} to position ${String(to + 1)} of ${String(views.length)}.`);
  };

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
      {views.length === 0 ? (
        <p className="m-0 text-sm text-fg-muted">None yet. Filter the list, then save it here.</p>
      ) : (
        <ul
          ref={list}
          className="m-0 grid list-none gap-1 p-0"
          onDragLeave={(e) => {
            if (drag === null) return;
            const to = e.relatedTarget;
            // Safari sends null while moving between child elements, so null is not "left".
            if (!(to instanceof Node) || e.currentTarget.contains(to)) return;
            setDrag({ name: drag.name, over: null });
          }}
          // The 4 px gap between rows belongs to the list: the line stays on the last row
          // passed, so a release there lands on that row instead of snapping back (#714).
          onDragOver={(e) => {
            if (over === null || e.isDefaultPrevented()) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          }}
          onDrop={(e) => {
            if (over === null || e.isDefaultPrevented()) return;
            e.preventDefault();
            row.drop(views.findIndex((v) => v.name === over));
          }}
        >
          {views.map((view, index) => (
            <ViewRow
              key={view.name}
              view={view}
              index={index}
              count={views.length}
              href={props.hrefOf(view.query)}
              drag={drag}
              from={dragFrom}
              landed={landed?.name === view.name ? landed : null}
              on={row}
            />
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

// 24 px at least, so three buttons side by side stay apart enough to hit (WCAG 2.5.8).
const TARGET = 'min-h-6 min-w-6 px-1! py-0!';

interface Drag {
  name: string;
  over: string | null;
}

interface RowHandlers {
  start: (view: string) => void;
  over: (view: string) => void;
  drop: (index: number) => void;
  end: () => void;
  step: (view: string, index: number, dir: Direction) => void;
  settled: () => void;
  remove: (view: string) => void;
}

function ViewRow(props: {
  view: SavedView;
  index: number;
  count: number;
  href: string;
  drag: Drag | null;
  /** Where the dragged view started, -1 with no drag. */
  from: number;
  landed: { how: 'settle' | 'snap-back'; again: boolean } | null;
  on: RowHandlers;
}): JSX.Element {
  const { view, index, count, drag, from, on } = props;
  const lifted = drag?.name === view.name;
  const target = drag !== null && drag.over === view.name && from !== index;
  const many = count > 1;
  return (
    <li
      data-view={view.name}
      draggable={many}
      {...(lifted ? { 'data-drag': 'lifted' } : {})}
      {...(target ? { 'data-drop': from < index ? 'after' : 'before' } : {})}
      {...(props.landed !== null && !lifted
        ? {
            'data-landed': props.landed.how,
            ...(props.landed.again ? { 'data-again': '' } : {}),
          }
        : {})}
      onAnimationEnd={on.settled}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        // Firefox starts a drag only with some data set.
        e.dataTransfer.setData('text/plain', view.name);
        on.start(view.name);
      }}
      // With the dragged view gone (another tab), no row takes the drop; dragend snaps it back.
      onDragOver={(e) => {
        if (drag === null || from === -1) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        on.over(view.name);
      }}
      onDrop={(e) => {
        if (drag === null || from === -1) return;
        e.preventDefault();
        on.drop(index);
      }}
      onDragEnd={on.end}
      className="saved-view flex items-center gap-1 rounded-control"
    >
      {many && <GripVertical {...ICON} className="shrink-0 cursor-grab text-fg-muted" />}
      <a href={props.href} draggable={false} className="min-w-0 flex-1 truncate">
        {view.name}
      </a>
      {many &&
        (['up', 'down'] as const).map((dir) => {
          const end = dir === 'up' ? index === 0 : index === count - 1;
          const Icon = dir === 'up' ? ArrowUp : ArrowDown;
          return (
            <Button
              key={dir}
              variant="ghost"
              className={TARGET}
              data-move={dir}
              aria-label={`Move view ${view.name} ${dir}`}
              // aria-disabled, not disabled, so focus stays on a view moved to the end.
              aria-disabled={end}
              onClick={() => {
                if (!end) on.step(view.name, index, dir);
              }}
            >
              <Icon {...ICON} />
            </Button>
          );
        })}
      <Button
        variant="ghost"
        className={TARGET}
        aria-label={`Delete view ${view.name}`}
        onClick={() => {
          on.remove(view.name);
        }}
      >
        <X {...ICON} />
      </Button>
    </li>
  );
}
