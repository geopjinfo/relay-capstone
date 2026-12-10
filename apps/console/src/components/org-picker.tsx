import type { MyOrgs } from '@relay/contract';
import { useId, useState, type JSX } from 'react';
import { FormDialog } from './form-dialog.js';

/**
 * Asked once after signing in, for people in more than one org (REQ-731): which one to open.
 * The org the console opened (the last used one, unless its workspace is gone) is marked and
 * picked already, so Enter keeps going where they left off.
 */
export function OrgPicker(props: {
  orgs: MyOrgs;
  current: string;
  onPick: (orgId: string) => void;
  onCancel: () => void;
}): JSX.Element {
  const [picked, setPicked] = useState(props.current);
  const name = useId();
  return (
    <FormDialog
      open
      title="Choose an organization"
      description="You belong to more than one. Switch any time from the menu in the header."
      submit="Open"
      returnFocus={false}
      onCancel={props.onCancel}
      onSubmit={() => {
        props.onPick(picked);
      }}
    >
      <fieldset className="m-0 grid gap-1 border-0 p-0">
        <legend className="sr-only">Organization</legend>
        {props.orgs.orgs.map((org) => {
          const usable = org.workspaces.some((w) => !w.archived);
          return (
            <label
              key={org.id}
              className="flex items-center gap-2 rounded-control px-2 py-1 has-checked:bg-subtle"
            >
              <input
                type="radio"
                name={name}
                value={org.id}
                checked={picked === org.id}
                disabled={!usable}
                onChange={() => {
                  setPicked(org.id);
                }}
              />
              <span>
                {org.name}
                {org.personal && ' (personal)'}
              </span>
              {org.id === props.current && <span className="text-sm text-fg-muted">Last used</span>}
              {!usable && <span className="text-sm text-fg-muted">No workspaces yet</span>}
            </label>
          );
        })}
      </fieldset>
    </FormDialog>
  );
}
