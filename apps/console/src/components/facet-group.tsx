import { useId, type JSX } from 'react';

export interface FacetOption<T extends string> {
  value: T;
  label: string;
  /** Shown beside the label; undefined when counts aren't known. */
  count?: number | undefined;
}

const COUNT = 'ml-auto font-mono text-xs text-fg-muted tabular-nums';
const OPTION =
  'flex items-center gap-2 rounded-control px-1.5 py-1 hover:bg-hover has-focus-visible:outline-2';

/**
 * A filter facet (REQ-246, REQ-257): a fieldset of checkboxes, or radios when `single`, each
 * with its count. The input's name carries the count, so a screen reader hears "failed, 3".
 */
export function FacetGroup<T extends string>(props: {
  legend: string;
  options: readonly FacetOption<T>[];
  selected: readonly T[];
  onChange: (selected: T[]) => void;
  single?: boolean;
  /** The radio that clears a single-choice facet, such as "Any". */
  anyLabel?: string;
}): JSX.Element {
  const name = useId();
  const { options, selected, onChange, single = false } = props;
  const toggle = (value: T, on: boolean): void => {
    if (single) onChange(on ? [value] : []);
    else onChange(on ? [...selected, value] : selected.filter((v) => v !== value));
  };
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="mb-1 font-mono text-[11px] tracking-[0.06em] text-fg-muted uppercase">
        {props.legend}
      </legend>
      {single && props.anyLabel !== undefined && (
        <label className={OPTION}>
          <input
            type="radio"
            name={name}
            checked={selected.length === 0}
            onChange={() => {
              onChange([]);
            }}
          />
          <span>{props.anyLabel}</span>
        </label>
      )}
      {options.map((option) => (
        <label key={option.value} className={OPTION}>
          <input
            type={single ? 'radio' : 'checkbox'}
            name={name}
            value={option.value}
            checked={selected.includes(option.value)}
            aria-label={
              option.count === undefined ? undefined : `${option.label}, ${String(option.count)}`
            }
            onChange={(e) => {
              toggle(option.value, e.currentTarget.checked);
            }}
          />
          <span>{option.label}</span>
          {option.count !== undefined && (
            <span aria-hidden="true" className={COUNT}>
              {option.count}
            </span>
          )}
        </label>
      ))}
    </fieldset>
  );
}
