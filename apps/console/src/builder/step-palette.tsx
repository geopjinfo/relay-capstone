import { useId, useState, type JSX } from 'react';
import type { CatalogNode } from '@relay/contract';
import { FormDialog } from '../components/form-dialog.js';

export interface PaletteStep {
  readonly type: string;
  readonly name: string;
  readonly description: string;
}

/** The catalog's steps as the palette lists them: the overlay's plain name, else the type. */
export function paletteSteps(nodes: readonly CatalogNode[]): PaletteStep[] {
  return nodes.map((n) => ({
    type: n.type,
    name: n.ui?.name ?? n.type,
    description: n.ui?.description ?? n.description ?? '',
  }));
}

/**
 * Picks a step type to add (REQ-316): a filter box and one radio per catalog step. REQ-513
 * grows it into the full step picker with categories and recent steps.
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
  const [picked, setPicked] = useState<string | null>(null);
  const filterId = useId();
  const words = filter.trim().toLowerCase();
  const shown = props.steps.filter(
    (s) =>
      words === '' ||
      s.name.toLowerCase().includes(words) ||
      s.type.toLowerCase().includes(words) ||
      s.description.toLowerCase().includes(words),
  );
  const close = (): void => {
    setFilter('');
    setPicked(null);
  };
  return (
    <FormDialog
      open={props.open}
      title="Add a step"
      description={props.where}
      submit="Add step"
      submitDisabled={picked === null}
      returnFocus={props.returnFocus}
      onCancel={() => {
        close();
        props.onCancel();
      }}
      onSubmit={() => {
        if (picked === null) return;
        close();
        props.onPick(picked);
      }}
    >
      <label htmlFor={filterId} className="grid gap-1 text-sm">
        Filter steps
        <input
          id={filterId}
          type="search"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
          }}
          className="rounded-control border px-2 py-1"
        />
      </label>
      <fieldset className="m-0 grid max-h-72 gap-1 overflow-y-auto border-0 p-0">
        <legend className="mb-1 text-sm font-medium">Step</legend>
        {props.notice !== null ? (
          <p className="m-0 text-sm text-fg-muted">{props.notice}</p>
        ) : (
          shown.length === 0 && <p className="m-0 text-sm text-fg-muted">No step matches.</p>
        )}
        {shown.map((s) => (
          <label key={s.type} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="step-type"
              value={s.type}
              checked={picked === s.type}
              onChange={() => {
                setPicked(s.type);
              }}
            />
            <span className="grid">
              <span>{s.name}</span>
              {s.description !== '' && (
                <span className="text-xs text-fg-muted">{s.description}</span>
              )}
            </span>
          </label>
        ))}
      </fieldset>
    </FormDialog>
  );
}
