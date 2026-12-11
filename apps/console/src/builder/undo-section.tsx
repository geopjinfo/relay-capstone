import { useId, useState, type JSX } from 'react';
import type { CatalogNode } from '@relay/contract';
import type { UndoAction } from '@relay/contract/undo-handler';
import { Button } from '../components/button.js';
import { formFields } from './param-form.js';
import { Field } from './step-form.js';
import type { UndoMode } from './undo-model.js';
import { FIELD_INPUT } from '../components/field.js';

const SMALL = 'px-2! py-0.5! text-xs';

const typeName = (node: CatalogNode): string => node.ui?.name ?? node.type;

/**
 * "Undo with" on a step that changes something outside Relay (REQ-583 part two): the step that
 * reverses it when a later step fails the run. The undos are saved with the workflow, compiled
 * into its failure handler; until then they are edits like any other.
 */
export function UndoSection(props: {
  nodeId: string;
  mode: UndoMode;
  undo: UndoAction | undefined;
  /** The catalog's step types; undefined while it loads. */
  types: readonly CatalogNode[] | undefined;
  onChange: (undo: UndoAction | undefined) => void;
  onLeave: () => void;
}): JSX.Element | null {
  const { mode, undo, nodeId } = props;
  const pickId = useId();
  const askId = useId();
  const messageId = useId();
  const outbound = (props.types ?? []).filter((t) => t.side_effect);
  const [picked, setPicked] = useState('');
  if (mode.kind === 'off') return null;
  const body = ((): JSX.Element => {
    switch (mode.kind) {
      case 'loading':
        return <p className="m-0">Loading this workflow’s undos…</p>;
      case 'failed':
        return (
          <p className="m-0">
            The failure handler didn’t load, so undos can’t be changed right now. Reload to try
            again.
          </p>
        );
      case 'other':
        return (
          <p className="m-0">
            {`Failures of this workflow already go to ${mode.handlerId}. Undos would replace that handler, so they aren’t offered here.`}
          </p>
        );
      case 'edited':
        return (
          <p className="m-0">
            {`${mode.handlerId} was changed outside the builder, so its undos are edited there.`}
          </p>
        );
      case 'ours':
        break;
    }
    if (undo === undefined) {
      return (
        <>
          <p className="m-0 text-fg-muted">
            {`If a later step fails the run, this step can be reversed, newest first. Write the undo’s settings as if it came right after ${nodeId}.`}
          </p>
          <label htmlFor={pickId} className="text-xs font-medium">
            Step that undoes this
          </label>
          <span className="flex gap-1">
            <select
              id={pickId}
              className={FIELD_INPUT}
              value={picked}
              onChange={(e) => {
                setPicked(e.target.value);
              }}
            >
              <option value="">Pick one</option>
              {outbound.map((t) => (
                <option key={t.type} value={t.type}>
                  {typeName(t)}
                </option>
              ))}
            </select>
            <Button
              variant="secondary"
              className={SMALL}
              disabled={picked === ''}
              onClick={() => {
                props.onChange({ type: picked, params: {} });
                props.onLeave();
                setPicked('');
              }}
            >
              Add undo
            </Button>
          </span>
        </>
      );
    }
    const entry =
      outbound.find((t) => t.type === undo.type) ?? props.types?.find((t) => t.type === undo.type);
    const always = entry?.requires_approval === true;
    const asked = undo.approval !== undefined;
    const set = (next: UndoAction): void => {
      props.onChange(next);
    };
    return (
      <>
        <p className="m-0">{`Undone with: ${entry === undefined ? undo.type : typeName(entry)}`}</p>
        <p className="m-0 text-fg-muted">
          {`Read what ${nodeId} returned with {{nodes.${nodeId}.output}}, and the run’s input with {{trigger.body}}.`}
        </p>
        {(entry === undefined ? [] : formFields(entry)).map((field) => (
          <Field
            key={`undo:${nodeId}:${field.key}`}
            field={field}
            value={undo.params[field.key]}
            onChange={(value) => {
              set({ ...undo, params: { ...undo.params, [field.key]: value } });
            }}
            onLeave={props.onLeave}
            issues={[]}
          />
        ))}
        <span className="flex items-center gap-2">
          <input
            id={askId}
            type="checkbox"
            checked={always || asked}
            disabled={always}
            onChange={(e) => {
              if (e.target.checked) {
                set({ ...undo, approval: { message: `Undo ${nodeId}?` } });
              } else {
                const { type, params } = undo;
                set({ type, params });
              }
              props.onLeave();
            }}
          />
          <label htmlFor={askId}>Ask a person before undoing</label>
        </span>
        {always && !asked && (
          <p className="m-0 text-fg-muted">
            This kind of step always asks a person first. Rejecting stops the undos still to run.
          </p>
        )}
        {asked && (
          <>
            <label htmlFor={messageId} className="text-xs font-medium">
              What the person is asked
            </label>
            <textarea
              id={messageId}
              rows={2}
              className={FIELD_INPUT}
              value={undo.approval.message}
              onChange={(e) => {
                set({ ...undo, approval: { message: e.target.value } });
              }}
              onBlur={props.onLeave}
            />
            <p className="m-0 text-fg-muted">Rejecting stops the undos still to run.</p>
          </>
        )}
        <span>
          <Button
            variant="secondary"
            className={SMALL}
            onClick={() => {
              props.onChange(undefined);
              props.onLeave();
            }}
          >
            Remove undo
          </Button>
        </span>
      </>
    );
  })();
  return (
    <section aria-labelledby={`${pickId}-title`} className="grid gap-1 text-sm">
      <h3 id={`${pickId}-title`} className="m-0 text-sm">
        Undo with
      </h3>
      {body}
    </section>
  );
}
