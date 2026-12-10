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
// A bar's option is a chip: the input stays visible inside it, and a picked chip goes ink-edged.
const CHIP =
  'inline-flex shrink-0 items-center gap-1.5 rounded-control border border-border bg-surface px-2 py-1 ' +
  'text-xs hover:bg-hover has-checked:border-fg has-checked:bg-subtle has-focus-visible:outline-2';

/**
 * `column` stacks a facet's options under its legend, for a side panel. `bar` lays them out as
 * a wrapping row of chips after the legend, for a filter bar above a list (D-2163).
 */
export type FacetLayout = 'column' | 'bar';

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
  layout?: FacetLayout;
}): JSX.Element {
  const name = useId();
  const { options, selected, onChange, single = false, layout = 'column' } = props;
  const bar = layout === 'bar';
  const optionClass = bar ? CHIP : OPTION;
  const toggle = (value: T, on: boolean): void => {
    if (single) onChange(on ? [value] : []);
    else onChange(on ? [...selected, value] : selected.filter((v) => v !== value));
  };
  return (
    <fieldset
      data-facet-layout={layout}
      className={
        bar
          ? // On a phone each facet is one row that scrolls sideways, so the list starts on the first
            // screen; below 24rem (320 px, 400% zoom) it wraps, as reflow (WCAG 1.4.10) asks.
            'm-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0 max-md:flex-nowrap max-md:overflow-x-auto max-md:pb-1 max-[24rem]:flex-wrap max-[24rem]:overflow-x-visible'
          : 'm-0 min-w-0 border-0 p-0'
      }
    >
      {/* Floated, a legend leaves the fieldset's border and sits in the row like any child. */}
      <legend
        className={
          bar
            ? 'float-left mr-1 w-20 shrink-0 label-caps text-fg-muted'
            : 'mb-1 label-caps text-fg-muted'
        }
      >
        {props.legend}
      </legend>
      {single && props.anyLabel !== undefined && (
        <label className={optionClass}>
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
        <label key={option.value} className={optionClass}>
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
