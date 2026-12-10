import type { JSX } from 'react';
import { readFields, type Field, type FieldValue } from './fields.js';

const LOCAL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const TERM = 'text-fg-muted';
// Each value is a container, so a nested group stacks once its own column gets narrow (D-2281).
const VALUE = '@container m-0 min-w-0 break-words';
const MUTED = 'text-fg-muted';

function More(props: { count: number; noun: string }): JSX.Element | null {
  if (props.count <= 0) return null;
  return (
    <p className={`m-0 text-sm ${MUTED}`}>
      and {props.count} more {props.noun}
      {props.count === 1 ? '' : 's'} not shown
    </p>
  );
}

function Rows(props: { fields: Field[]; more: number }): JSX.Element {
  return (
    <>
      <dl className="m-0 grid grid-cols-1 gap-x-3 gap-y-1 text-sm @[22rem]:grid-cols-[minmax(6rem,12rem)_minmax(0,1fr)]">
        {props.fields.map((f, i) => (
          // Keys are unique within an object, but the index keeps React's key stable and safe.
          <div key={`${String(i)}:${f.key}`} className="contents">
            <dt className={TERM} title={f.key}>
              {f.label}
            </dt>
            <dd className={VALUE}>
              <Value value={f.value} />
            </dd>
          </div>
        ))}
      </dl>
      <More count={props.more} noun="field" />
    </>
  );
}

function Value(props: { value: FieldValue }): JSX.Element {
  const { value } = props;
  switch (value.kind) {
    case 'none':
      return <span className={MUTED}>None</span>;
    case 'empty':
      return <span className={MUTED}>Empty</span>;
    case 'boolean':
      return <>{value.value ? 'Yes' : 'No'}</>;
    case 'number':
      return <span className="tabular-nums">{value.text}</span>;
    case 'currency':
      return <span className="tabular-nums">{value.text}</span>;
    case 'email':
      // Text, never a mailto link: the address is untrusted data (REQ-040).
      return <span className="break-all">{value.text}</span>;
    case 'date':
      return (
        <time dateTime={value.raw} title={value.raw}>
          {value.text}
        </time>
      );
    case 'datetime':
      // The raw value may carry any offset, so the hover shows it as sent rather than calling it UTC.
      return (
        <time dateTime={value.raw} title={value.raw}>
          {LOCAL.format(new Date(value.raw))}
        </time>
      );
    case 'text':
      return (
        <span className="whitespace-pre-wrap">
          {value.text}
          {value.cut > 0 && (
            <span className={MUTED}>
              {' '}
              … {value.cut} more character{value.cut === 1 ? '' : 's'}
            </span>
          )}
        </span>
      );
    case 'too_deep':
      return <span className={MUTED}>More levels than this view shows</span>;
    case 'group':
      if (value.fields.length === 0 && value.more === 0)
        return <span className={MUTED}>No fields</span>;
      return (
        <div className="grid gap-1 border-l border-border pl-2">
          <Rows fields={value.fields} more={value.more} />
        </div>
      );
    case 'list':
      if (value.items.length === 0 && value.more === 0) return <span className={MUTED}>None</span>;
      return (
        <div className="grid gap-1">
          <ol className="m-0 grid list-decimal gap-1 pl-5">
            {value.items.map((item, i) => (
              <li key={i}>
                <Value value={item} />
              </li>
            ))}
          </ol>
          <More count={value.more} noun="item" />
        </div>
      );
  }
}

/**
 * Any JSON value as labelled, typed rows (REQ-360): schema titles or sentence-case keys,
 * currency, email, dates, nested groups and lists. Everything is escaped text; nothing in the
 * value becomes markup or a link.
 */
export function FieldsView(props: {
  value: unknown;
  schema?: unknown;
  label: string;
}): JSX.Element {
  const value = readFields(props.value, props.schema);
  return (
    // Focusable like JsonView, so a keyboard user can reach and scroll a long body.
    <div
      role="group"
      aria-label={props.label}
      tabIndex={0}
      className="@container grid min-w-0 gap-1"
    >
      {value.kind === 'group' ? (
        value.fields.length === 0 && value.more === 0 ? (
          <p className={`m-0 text-sm ${MUTED}`}>No fields</p>
        ) : (
          <Rows fields={value.fields} more={value.more} />
        )
      ) : (
        // A div, not a p: a list or group here holds block elements.
        <div className="text-sm">
          <Value value={value} />
        </div>
      )}
    </div>
  );
}
