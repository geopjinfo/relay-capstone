import { useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import type { CatalogNode, StepCategory } from '@relay/contract';
import { FormDialog } from '../components/form-dialog.js';
import { IntegrationMark } from '../components/integration-mark.js';
import { vendorOf } from '../components/integration-vendor.js';
import { CATEGORIES, CategoryMark } from './categories.js';
import { readRecent, rememberStep } from './recent-steps.js';

export interface PaletteStep {
  readonly type: string;
  readonly name: string;
  readonly description: string;
  /** Null when the overlay has no entry for the type; the picker files it under Other. */
  readonly category: StepCategory | null;
}

const OTHER = 'other';

/** The catalog's steps as the palette lists them: the overlay's plain name, else the type. */
export function paletteSteps(nodes: readonly CatalogNode[]): PaletteStep[] {
  return nodes.map((n) => ({
    type: n.type,
    name: n.ui?.name ?? n.type,
    description: n.ui?.description ?? n.description ?? '',
    category: n.ui?.category ?? null,
  }));
}

/**
 * The step picker (REQ-513, grown from the REQ-316 palette): search, a category filter, the
 * steps last picked in this browser first, and Enter to add from the search box or the list.
 * Cancel and Escape return focus to whatever opened it.
 */
export function StepPalette(props: {
  open: boolean;
  where: string;
  steps: readonly PaletteStep[];
  /** Said instead of the list while the catalog loads or after it failed. */
  notice: string | null;
  returnFocus: boolean;
  onPick: (type: string) => void;
  onCancel: () => void;
}): JSX.Element {
  const [filter, setFilter] = useState('');
  const [category, setCategory] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [recent, setRecent] = useState(readRecent);
  const list = useRef<HTMLDivElement>(null);
  const filterId = useId();
  const categoryId = useId();
  const words = filter.trim().toLowerCase();
  const shown = props.steps.filter(
    (s) =>
      (category === '' || (s.category ?? OTHER) === category) &&
      (words === '' ||
        s.name.toLowerCase().includes(words) ||
        s.type.toLowerCase().includes(words) ||
        s.description.toLowerCase().includes(words)),
  );
  // A pick the filters now hide isn't one the person can see, so it can't be added.
  const chosen = shown.some((s) => s.type === picked) ? picked : null;
  const recentShown = recent.flatMap((t) => shown.filter((s) => s.type === t));
  const rest = shown.filter((s) => !recent.includes(s.type));
  const present = new Set<string>(props.steps.map((s) => s.category ?? OTHER));
  const categories = [
    ...CATEGORIES.filter((c) => present.has(c.id)).map((c) => ({ value: c.id, label: c.label })),
    ...(present.has(OTHER) ? [{ value: OTHER, label: 'Other' }] : []),
  ];
  const reset = (): void => {
    setFilter('');
    setCategory('');
    setPicked(null);
  };
  const pick = (type: string): void => {
    reset();
    setRecent(rememberStep(type));
    props.onPick(type);
  };
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      list.current?.querySelector<HTMLInputElement>('input[type="radio"]')?.focus();
    } else if (e.key === 'Enter' && chosen === null) {
      e.preventDefault();
      const [only] = shown;
      if (shown.length === 1 && only !== undefined) pick(only.type);
    }
  };
  const group = (legend: string, steps: readonly PaletteStep[]): JSX.Element => (
    <fieldset className="m-0 grid gap-1 border-0 p-0">
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      {steps.map((s) => (
        <label key={s.type} className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name="step-type"
            value={s.type}
            checked={picked === s.type}
            onChange={() => {
              setPicked(s.type);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              pick(s.type);
            }}
          />
          <span className="grid flex-1">
            <span className="flex items-center gap-1">
              <PickerMark type={s.type} />
              {s.name}
            </span>
            {s.description !== '' && <span className="text-xs text-fg-muted">{s.description}</span>}
          </span>
          <CategoryMark category={s.category} />
        </label>
      ))}
    </fieldset>
  );
  return (
    <FormDialog
      open={props.open}
      title="Add a step"
      description={props.where}
      submit="Add step"
      submitDisabled={chosen === null}
      returnFocus={props.returnFocus}
      onCancel={() => {
        reset();
        props.onCancel();
      }}
      onSubmit={() => {
        if (chosen !== null) pick(chosen);
      }}
    >
      <div className="flex flex-wrap gap-2">
        <label htmlFor={filterId} className="grid flex-1 gap-1 text-sm">
          Filter steps
          <input
            id={filterId}
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
            }}
            onKeyDown={onSearchKey}
            className="rounded-control border px-2 py-1"
          />
        </label>
        <label htmlFor={categoryId} className="grid gap-1 text-sm">
          Category
          <select
            id={categoryId}
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
            }}
            className="rounded-control border px-2 py-1"
          >
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div ref={list} className="grid max-h-72 gap-3 overflow-y-auto">
        {props.notice !== null ? (
          <p className="m-0 text-sm text-fg-muted">{props.notice}</p>
        ) : (
          shown.length === 0 && <p className="m-0 text-sm text-fg-muted">No step matches.</p>
        )}
        {recentShown.length > 0 && group('Recent', recentShown)}
        {rest.length > 0 && group('Steps', rest)}
      </div>
    </FormDialog>
  );
}

function PickerMark(props: { type: string }): JSX.Element | null {
  const vendor = vendorOf(props.type);
  return vendor === null ? null : <IntegrationMark name={vendor} />;
}
