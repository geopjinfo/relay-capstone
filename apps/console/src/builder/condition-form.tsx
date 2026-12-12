import { useId, useState, type JSX, type ReactNode } from 'react';
import { BRANCH_NAME_MAX, branchName, type BranchNames } from './condition-model.js';
import { groupCost, type ConditionGroup, type Join } from './condition-group.js';
import { Button } from '../components/button.js';
import { FIELD_INPUT } from '../components/field.js';

/** What the editor works out for the selected condition (REQ-320). */
export interface ConditionData {
  /** The values the left side can take, when the trigger or a step says; null when unknown. */
  readonly choices: readonly string[] | null;
  /** Why "is more than" or "is less than" can't work on each side, or null. */
  readonly numeric: { readonly left: string | null; readonly right: string | null } | null;
  readonly names: BranchNames;
  readonly onNames: (names: BranchNames) => void;
  /** The AND/OR group this condition is part of, and the workflow's step cap. */
  readonly group: ConditionGroup;
  readonly maxSteps: number;
  readonly onAddToGroup: (join: Join) => void;
  /** Rewires the group to the other join, as one edit. */
  readonly onSwitchJoin: () => void;
  /** Cuts this step out of its group, as one edit. */
  readonly onRemoveFromGroup: () => void;
}

const JOIN_WORDS: Record<Join, string> = { and: 'all', or: 'any' };
const JOIN_LABELS: Record<Join, string> = {
  and: 'All must pass (AND)',
  or: 'Any can pass (OR)',
};

/** Two-option segmented control for the group's join; pressing the other one switches it. */
function JoinSwitch(props: { join: Join; onSwitch: () => void }): JSX.Element {
  return (
    <div role="group" aria-label="Group kind" className="flex">
      {(['and', 'or'] as const).map((j, i) => (
        <Button
          key={j}
          variant="secondary"
          aria-pressed={props.join === j}
          className={`aria-pressed:border-accent aria-pressed:bg-subtle ${i === 0 ? 'rounded-r-none' : '-ml-px rounded-l-none'}`}
          onClick={() => {
            if (props.join !== j) props.onSwitch();
          }}
        >
          {JOIN_LABELS[j]}
        </Button>
      ))}
    </div>
  );
}

/** The group a condition is in, its step cost, and buttons to add to it (REQ-320). */
function GroupSection(props: { data: ConditionData }): JSX.Element {
  const id = useId();
  const { group, maxSteps, onAddToGroup, onSwitchJoin, onRemoveFromGroup } = props.data;
  const joins: readonly Join[] = group.join === null ? ['and', 'or'] : [group.join];
  const buttons = (
    <div className="flex flex-wrap gap-1">
      {joins.map((j) => (
        <Button
          key={j}
          variant="secondary"
          onClick={() => {
            onAddToGroup(j);
          }}
        >
          {`Add an ${j.toUpperCase()} condition`}
        </Button>
      ))}
    </div>
  );
  if (group.join === null) return buttons;
  return (
    <section aria-labelledby={id} className="grid gap-1 text-sm">
      <h4 id={id} className="m-0 text-sm">
        {`${group.join.toUpperCase()} group`}
      </h4>
      <JoinSwitch join={group.join} onSwitch={onSwitchJoin} />
      <p className="m-0">{`Yes only when ${JOIN_WORDS[group.join]} of ${group.ids.join(', ')} hold.`}</p>
      <p className="m-0 text-xs">{groupCost(group, maxSteps)}</p>
      <div className="flex flex-wrap gap-1">
        {buttons}
        <Button variant="ghost" onClick={onRemoveFromGroup}>
          Remove from group
        </Button>
      </div>
    </section>
  );
}

// Options carry positions, not the values: a choice comes from the definition and could be any text.
const OTHER = 'other';
const PICK = 'pick';

function BranchName(props: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (text: string) => void;
  onLeave: () => void;
}): JSX.Element {
  const id = useId();
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        {props.label}
      </label>
      <input
        id={id}
        value={props.value}
        maxLength={BRANCH_NAME_MAX}
        placeholder={props.placeholder}
        onChange={(e) => {
          props.onChange(e.target.value);
        }}
        onBlur={props.onLeave}
        className={FIELD_INPUT}
      />
    </div>
  );
}

/**
 * A condition step as a sentence (REQ-320): "If [value] [comparison] [compare with]", then a name
 * for each way out. The value and comparison are the generated fields passed in; the right side
 * becomes a select when the value is a field with known choices, with "Other value…" for the rest.
 */
export function ConditionForm(props: {
  data: ConditionData;
  right: string;
  leftField: ReactNode;
  opField: ReactNode;
  /** The plain right-side field, labelled for when it isn't one of the choices. */
  rightField: ReactNode;
  onRight: (value: string) => void;
  onLeave: () => void;
}): JSX.Element {
  const { data } = props;
  const id = useId();
  const choices = data.choices;
  const listed = choices !== null && choices.includes(props.right);
  // A value outside the choices (or typed before they were known) stays editable as text.
  const [other, setOther] = useState(!listed && props.right !== '');
  const typing = choices === null || other || (!listed && props.right !== '');
  const warning = [
    data.numeric?.left == null ? null : `the value: ${data.numeric.left}`,
    data.numeric?.right == null ? null : `compare with: ${data.numeric.right}`,
  ].filter((w): w is string => w !== null);

  return (
    <section aria-labelledby={`${id}-if`} className="grid gap-3">
      <h4 id={`${id}-if`} className="m-0 text-sm">
        If
      </h4>
      {props.leftField}
      {props.opField}
      {choices !== null && (
        <div className="grid gap-1 text-sm">
          <label htmlFor={`${id}-choice`} className="font-medium">
            Compare with
          </label>
          <select
            id={`${id}-choice`}
            value={
              typing
                ? OTHER
                : props.right === ''
                  ? PICK
                  : `c${String(choices.indexOf(props.right))}`
            }
            onChange={(e) => {
              const v = e.target.value;
              setOther(v === OTHER);
              const picked = v.startsWith('c') ? choices[Number(v.slice(1))] : undefined;
              if (picked !== undefined) props.onRight(picked);
              props.onLeave();
            }}
            className={FIELD_INPUT}
          >
            {!typing && props.right === '' && <option value={PICK}>Pick one</option>}
            {choices.map((c, i) => (
              <option key={c} value={`c${String(i)}`}>
                {c}
              </option>
            ))}
            <option value={OTHER}>Other value…</option>
          </select>
        </div>
      )}
      {typing && props.rightField}
      {/* Always in the page, so a screen reader hears the warning when a change brings it. */}
      <p role="status" className="m-0 text-xs text-warning-text empty:hidden">
        {warning.length > 0
          ? `To check: this comparison needs two numbers, and ${warning.join('; ')}. A run that reaches it fails.`
          : ''}
      </p>
      <GroupSection data={data} />
      <h4 className="m-0 text-sm">Then</h4>
      <BranchName
        label="Name for Yes"
        placeholder="Yes"
        value={data.names.on_true ?? ''}
        onChange={(text) => {
          data.onNames({ ...data.names, on_true: text });
        }}
        onLeave={() => {
          data.onNames({ ...data.names, on_true: branchName(data.names.on_true ?? '') });
          props.onLeave();
        }}
      />
      <BranchName
        label="Name for No"
        placeholder="No"
        value={data.names.on_false ?? ''}
        onChange={(text) => {
          data.onNames({ ...data.names, on_false: text });
        }}
        onLeave={() => {
          data.onNames({ ...data.names, on_false: branchName(data.names.on_false ?? '') });
          props.onLeave();
        }}
      />
    </section>
  );
}
