import type { JSX } from 'react';
import { Button } from '../components/button.js';
import { GROUP_LABEL_MAX, groupName, type Group } from './groups.js';

const SMALL = 'px-2! py-0.5! text-xs';

export interface GroupsPanelProps {
  readonly groups: readonly Group[];
  /** The steps in each group, by group id. */
  readonly members: ReadonlyMap<string, readonly string[]>;
  readonly onRename: (id: string, label: string) => void;
  /** Leaving a name field, so the next name typed there is its own undo step. */
  readonly onLeave: () => void;
  readonly onSelect: (steps: readonly string[]) => void;
  readonly onUngroup: (id: string) => void;
  /** Draws the group's steps as one card on the canvas, or as themselves again. */
  readonly onFold: (id: string, folded: boolean) => void;
}

/**
 * The groups as a list (REQ-326 part four): named and taken apart here, while steps join a group
 * from the step actions and the canvas draws a frame around each.
 */
export function GroupsPanel(props: GroupsPanelProps): JSX.Element {
  return (
    <section aria-labelledby="canvas-groups" className="grid gap-2 rounded-control border p-3">
      <h2 id="canvas-groups" className="m-0 text-base">
        Groups
      </h2>
      {props.groups.length === 0 ? (
        <p className="m-0 text-sm text-fg-muted">
          Select steps and choose Group to frame them together on the canvas. Runs never see groups.
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {props.groups.map((group, i) => {
            const n = String(i + 1);
            const steps = props.members.get(group.id) ?? [];
            const count = `${String(steps.length)} ${steps.length === 1 ? 'step' : 'steps'}`;
            return (
              <li key={group.id} className="grid gap-1">
                <label htmlFor={`group-${group.id}`} className="text-sm font-medium">
                  {`Group ${n} name`}
                </label>
                <input
                  id={`group-${group.id}`}
                  className="rounded-control border px-2 py-1 text-sm"
                  value={group.label}
                  maxLength={GROUP_LABEL_MAX}
                  aria-describedby={`group-${group.id}-count`}
                  onChange={(e) => {
                    props.onRename(group.id, e.target.value);
                  }}
                  onBlur={props.onLeave}
                />
                <span id={`group-${group.id}-count`} className="text-xs text-fg-muted">
                  {steps.length === 0 ? 'No steps' : `${count}: ${steps.join(', ')}`}
                </span>
                <div className="flex flex-wrap gap-1">
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-label={`Select its steps: ${groupName(group)}`}
                    disabled={steps.length === 0}
                    onClick={() => {
                      props.onSelect(steps);
                    }}
                  >
                    Select its steps
                  </Button>
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-label={`${group.collapsed === true ? 'Unfold' : 'Fold'} ${groupName(group)}`}
                    disabled={steps.length === 0}
                    onClick={() => {
                      props.onFold(group.id, group.collapsed !== true);
                    }}
                  >
                    {group.collapsed === true ? 'Unfold' : 'Fold'}
                  </Button>
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-label={`Ungroup ${groupName(group)}`}
                    onClick={() => {
                      props.onUngroup(group.id);
                    }}
                  >
                    Ungroup
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
