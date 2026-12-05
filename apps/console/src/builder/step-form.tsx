import { useId, useState, type JSX } from 'react';
import type { CatalogNode } from '@relay/contract';
import type { NodeDef } from './edits.js';
import type { Issue } from './issues.js';
import {
  displayText,
  DURATION_UNITS,
  durationParts,
  formFields,
  parseField,
  unlistedParams,
  type DurationUnit,
  type FormField,
} from './param-form.js';

/** The longest plain step name the layout sidecar keeps (`WorkflowUiNode.label`). */
export const STEP_NAME_MAX = 120;

const INPUT = 'w-full rounded-control border px-2 py-1';
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function initial(field: FormField, value: unknown): { text: string; unit: DurationUnit } {
  if (field.kind !== 'duration') return { text: displayText(field, value), unit: 'minutes' };
  const { amount, unit } = durationParts(value);
  return { text: amount, unit };
}

/**
 * One generated field. What's typed stays here, so a half-typed number isn't lost; each valid
 * value goes straight into the definition, and an undo that changes the value resets the text.
 */
function Field(props: {
  field: FormField;
  value: unknown;
  onChange: (value: unknown) => void;
  onLeave: () => void;
  /** What the last check found on this param (REQ-323). */
  issues: readonly Issue[];
}): JSX.Element {
  const { field, value, issues } = props;
  const [local, setLocal] = useState(() => ({ value, ...initial(field, value) }));
  const shown = same(local.value, value) ? local : { value, ...initial(field, value) };
  if (shown !== local) setLocal(shown);
  const parsed = parseField(field, shown.text, shown.unit);
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const issuesId = `${id}-issues`;
  const describedBy =
    [
      field.help === undefined ? '' : helpId,
      parsed.ok ? '' : errorId,
      issues.length === 0 ? '' : issuesId,
    ]
      .join(' ')
      .trim() || undefined;

  const change = (text: string, unit: DurationUnit = shown.unit): void => {
    const next = parseField(field, text, unit);
    const committed = next.ok && !same(next.value, value) ? next.value : value;
    setLocal({ value: committed, text, unit });
    if (next.ok && !same(next.value, value)) props.onChange(next.value);
  };
  const common = {
    id,
    'aria-invalid': !parsed.ok || issues.some((i) => i.severity === 'error'),
    'aria-required': field.required,
    'aria-describedby': describedBy,
    onBlur: props.onLeave,
  };

  let input: JSX.Element;
  switch (field.kind) {
    case 'select':
      input = (
        <select
          {...common}
          value={shown.text}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={INPUT}
        >
          <option value="">{field.required ? 'Pick one' : 'Not set'}</option>
          {field.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case 'textarea':
    case 'json':
      input = (
        <textarea
          {...common}
          rows={field.kind === 'json' ? 5 : 4}
          value={shown.text}
          placeholder={field.placeholder}
          spellCheck={field.kind !== 'json'}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={`${INPUT}${field.kind === 'json' ? ' font-mono text-xs' : ''}`}
        />
      );
      break;
    case 'duration':
      input = (
        <span className="flex gap-2">
          <input
            {...common}
            inputMode="decimal"
            value={shown.text}
            onChange={(e) => {
              change(e.target.value);
            }}
            className={INPUT}
          />
          <select
            aria-label={`Unit for ${field.label}`}
            value={shown.unit}
            onChange={(e) => {
              const unit = DURATION_UNITS.find((u) => u.unit === e.target.value)?.unit;
              if (unit !== undefined) change(shown.text, unit);
            }}
            className="rounded-control border px-2 py-1"
          >
            {DURATION_UNITS.map((u) => (
              <option key={u.unit} value={u.unit}>
                {u.unit}
              </option>
            ))}
          </select>
        </span>
      );
      break;
    case 'currency':
      input = (
        <span className="flex items-center gap-1">
          <span aria-hidden="true">$</span>
          <input
            {...common}
            inputMode="decimal"
            value={shown.text}
            placeholder={field.placeholder ?? '0.00'}
            onChange={(e) => {
              change(e.target.value);
            }}
            className={INPUT}
          />
        </span>
      );
      break;
    case 'number':
    case 'text':
      input = (
        <input
          {...common}
          inputMode={field.kind === 'number' ? 'decimal' : undefined}
          value={shown.text}
          placeholder={field.placeholder}
          onChange={(e) => {
            change(e.target.value);
          }}
          className={INPUT}
        />
      );
  }
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        {field.label}
        {field.required && (
          <span aria-hidden="true" className="text-fg-muted">
            {' '}
            (required)
          </span>
        )}
      </label>
      {input}
      {field.help !== undefined && (
        <p id={helpId} className="m-0 text-xs text-fg-muted">
          {field.help}
        </p>
      )}
      {!parsed.ok && (
        <p id={errorId} className="m-0 text-xs text-danger-text">
          {parsed.message}
        </p>
      )}
      {issues.length > 0 && (
        <ul id={issuesId} className="m-0 grid gap-0.5 pl-4 text-xs">
          {issues.map((i) => (
            <li key={i.key} className={i.severity === 'error' ? 'text-danger-text' : ''}>
              {`${i.severity === 'error' ? 'To fix' : 'To check'}: ${i.message}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export type CatalogEntry =
  | { readonly state: 'loading' | 'error' }
  | { readonly state: 'ready'; readonly node: CatalogNode | undefined };

/**
 * The selected step's settings (REQ-318): its plain name, kept apart from the id templates use,
 * then a form generated from the catalog's `params_schema` and overlay.
 */
export function StepForm(props: {
  node: NodeDef;
  catalog: CatalogEntry;
  name: string;
  onName: (name: string) => void;
  onParam: (key: string, value: unknown) => void;
  onLeave: () => void;
  /** The last check's findings on this step: by param, and the rest (REQ-323). */
  issues?: { fields: ReadonlyMap<string, readonly Issue[]>; other: readonly Issue[] };
}): JSX.Element {
  const { node, catalog } = props;
  const nameId = useId();
  const entry = catalog.state === 'ready' ? catalog.node : undefined;
  const fields = entry === undefined ? [] : formFields(entry);
  // A finding on a param the form doesn't draw (catalog not loaded, or a param it doesn't list)
  // still has to show somewhere.
  const drawn = new Set(fields.map((f) => f.key));
  const other = [
    ...[...(props.issues?.fields ?? new Map<string, readonly Issue[]>())]
      .filter(([key]) => !drawn.has(key))
      .flatMap(([, issues]) => issues),
    ...(props.issues?.other ?? []),
  ];
  const unlisted = entry === undefined ? [] : unlistedParams(entry, node.params);
  return (
    <section aria-labelledby={`${nameId}-title`} className="grid gap-3">
      <h3 id={`${nameId}-title`} className="m-0 text-sm">
        {entry?.ui?.name === undefined ? 'Settings' : `Settings: ${entry.ui.name}`}
      </h3>
      <div className="grid gap-1 text-sm">
        <label htmlFor={nameId} className="font-medium">
          Name
        </label>
        <input
          id={nameId}
          value={props.name}
          maxLength={STEP_NAME_MAX}
          placeholder={entry?.ui?.name}
          aria-describedby={`${nameId}-help`}
          onChange={(e) => {
            props.onName(e.target.value);
          }}
          className={INPUT}
        />
        <p id={`${nameId}-help`} className="m-0 text-xs text-fg-muted">
          {'A plain name shown on the card. Templates keep using the ID: '}
          <code>{node.id}</code>
        </p>
      </div>
      {catalog.state === 'loading' && <p className="m-0 text-sm">Loading this step’s settings…</p>}
      {catalog.state === 'error' && (
        <p className="m-0 text-sm">
          This step’s settings didn’t load. Reload the page to try again.
        </p>
      )}
      {catalog.state === 'ready' && entry === undefined && (
        <p className="m-0 text-sm">
          {`The catalog has no ${node.type} step, so its settings can't be shown here.`}
        </p>
      )}
      {fields.map((field) => (
        <Field
          key={`${node.id}:${field.key}`}
          field={field}
          value={node.params?.[field.key]}
          onChange={(value) => {
            props.onParam(field.key, value);
          }}
          onLeave={props.onLeave}
          issues={props.issues?.fields.get(field.key) ?? []}
        />
      ))}
      {other.length > 0 && (
        <section aria-labelledby={`${nameId}-issues`} className="grid gap-1 text-sm">
          <h4 id={`${nameId}-issues`} className="m-0 text-sm">
            Issues on this step
          </h4>
          <ul className="m-0 grid gap-0.5 pl-4 text-xs">
            {other.map((i) => (
              <li key={i.key} className={i.severity === 'error' ? 'text-danger-text' : ''}>
                {`${i.severity === 'error' ? 'To fix' : 'To check'}: ${i.message}${i.field === null ? '' : ` (${i.field})`}`}
              </li>
            ))}
          </ul>
        </section>
      )}
      {unlisted.length > 0 && (
        <p className="m-0 text-sm text-danger-text">
          {`Publish refuses settings the catalog doesn't list for this step: ${unlisted.join(', ')}.`}
        </p>
      )}
    </section>
  );
}
