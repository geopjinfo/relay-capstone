import { Tabs } from '@base-ui/react/tabs';
import { useState, type JSX } from 'react';
import { useView } from '../app/view.js';
import { readFields, type Field, type FieldValue } from './fields.js';
import { JsonView } from './json-view.js';

const LOCAL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const TERM = 'text-fg-muted';
const VALUE = 'm-0 min-w-0 break-words';
const MUTED = 'text-fg-muted';
const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted data-[active]:border-accent data-[active]:text-fg';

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
      <dl className="m-0 grid grid-cols-[minmax(6rem,12rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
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
    <div role="group" aria-label={props.label} tabIndex={0} className="grid min-w-0 gap-1">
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

/**
 * Fields for everyone, and the raw JSON beside them as a second tab in the Developer view
 * (REQ-360). The Simple view has no JSON tab; a switch to it while JSON is open goes back to
 * Fields.
 */
export function FieldsWithJson(props: {
  value: unknown;
  schema?: unknown;
  label: string;
}): JSX.Element {
  const developer = useView() === 'developer';
  const [tab, setTab] = useState<'fields' | 'json'>('fields');
  if (!developer)
    return <FieldsView value={props.value} schema={props.schema} label={props.label} />;
  return (
    <Tabs.Root
      value={tab}
      onValueChange={(next) => {
        setTab(next === 'json' ? 'json' : 'fields');
      }}
      className="grid gap-2"
    >
      <Tabs.List aria-label={`${props.label} views`} className="flex gap-1 border-b border-border">
        <Tabs.Tab value="fields" className={TAB}>
          Fields
        </Tabs.Tab>
        <Tabs.Tab value="json" className={TAB}>
          JSON
        </Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="fields">
        <FieldsView value={props.value} schema={props.schema} label={props.label} />
      </Tabs.Panel>
      <Tabs.Panel value="json">
        <JsonView value={props.value} label={`${props.label} as JSON`} />
      </Tabs.Panel>
    </Tabs.Root>
  );
}
