import { Tabs } from '@base-ui/react/tabs';
import { useState, type JSX } from 'react';
import { useView } from '../app/view.js';
import { FieldsView } from './fields-view.js';
import { JsonView } from './json-view.js';

// Apart from FieldsView so a page that only shows fields (the approvals pane) doesn't share the
// Tabs code with the run page; that shared chunk pushed the first load over its budget (REQ-244).
const TAB =
  'cursor-pointer border-b-2 border-transparent bg-transparent px-2 py-1 text-sm text-fg-muted data-[active]:border-accent data-[active]:text-fg';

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
