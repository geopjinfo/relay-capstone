import { useMemo, useState, type JSX } from 'react';
import type { Workflow, WorkflowDefinition } from '@relay/contract';
import type { StepIdempotency } from '@relay/contract/idempotency';
import { ErrorBanner } from '../components/error-banner.js';
import { FormDialog } from '../components/form-dialog.js';
import { JsonDiff } from '../components/json-diff.js';
import { TechnicalDetails } from '../components/technical-details.js';
import { limitsEnforced, useBootFlags } from '../hooks/use-profile.js';
import { useVersionAction } from '../hooks/use-workflow-console.js';
import { Narration } from '../narrator/narration.js';
import type { StepNames } from '@relay/contract/narrate';
import { draftChanges } from './draft-changes.js';
import { IdempotencySummary } from './idempotency-badge.js';
import { estimatePublish } from './publish-estimate.js';
import { PublishEstimate } from './publish-estimate-panel.js';
import { usePublishCost } from './use-publish-cost.js';
import { whereOf } from './issues-panel.js';
import { useSaveDraft } from './use-save-draft.js';
import { useUndoHandlerWrites } from './use-undo-handler.js';
import type { UndoSave } from './undo-model.js';
import type { Checks } from './use-validation.js';

/** Whether publish may go ahead, and if not, why: only errors on this very definition block. */
export function publishBlock(checks: Checks, definition: WorkflowDefinition): string | null {
  if (checks.status === 'unavailable') return null;
  if (checks.status === 'failed') return "The check didn't run, so there's nothing to go on yet.";
  if (checks.status === 'checking' || checks.checked !== definition)
    return 'Checking the latest edit…';
  return checks.issues.some((i) => i.severity === 'error')
    ? 'Fix the issues that block publish first.'
    : null;
}

/**
 * The publish dialog (REQ-323): what publish would refuse or warn about, what changed since the
 * saved definition, and what the workflow will do. Publishing an edit saves it first (D-024 turns
 * a published workflow back to draft for that moment), then publishes. Only a clean check of the
 * definition on screen lets it through, so publish refusing what was just saved is the rare case.
 */
export function PublishDialog(props: {
  open: boolean;
  workflowId: string;
  saved: WorkflowDefinition;
  definition: WorkflowDefinition;
  checks: Checks;
  names: StepNames;
  /** Each side-effect step's badge (REQ-480); left out, the list isn't shown. */
  badges?: ReadonlyMap<string, StepIdempotency>;
  /** Plain step names by node id, where the person gave one. */
  stepNames?: Readonly<Record<string, string>>;
  /** The undo handler to save first (REQ-583); null when undos aren't offered. */
  undoSave?: { readonly handlerId: string; readonly save: UndoSave } | null;
  onCancel: () => void;
  onSaved: (definition: WorkflowDefinition) => void;
  onPublished: (workflow: Workflow) => void;
}): JSX.Element {
  const { checks, definition, workflowId } = props;
  const saveDraft = useSaveDraft(workflowId);
  const publish = useVersionAction(workflowId);
  const boot = useBootFlags();
  // Reachable AI steps only, as the estimate counts them: an AI node no path reaches costs nothing.
  const aiSteps = useMemo(
    () => (props.open ? estimatePublish(definition).aiSteps : 0),
    [props.open, definition],
  );
  const cost = usePublishCost(workflowId, props.open, aiSteps > 0);
  const handlerWrites = useUndoHandlerWrites();
  const undo = props.undoSave ?? null;
  // How far the handler got, by its content: a retry never creates it twice, and a definition
  // already stored is only published.
  const [handlerDone, setHandlerDone] = useState<{
    key: string;
    stage: 'stored' | 'published';
  } | null>(null);
  const [state, setState] = useState<
    | { kind: 'idle' | 'sending' }
    | { kind: 'failed'; error: unknown; saved: boolean; offline: boolean }
  >({ kind: 'idle' });
  // A closed dialog shows no diff, so typing in a large draft doesn't pay for one (D-1902).
  const changes = useMemo(
    () => (props.open ? draftChanges(props.saved, definition) : []),
    [props.open, props.saved, definition],
  );
  const block =
    undo?.save.kind === 'refused' ? undo.save.message : publishBlock(checks, definition);
  // Findings about an earlier edit would mislead here, so only the check of this one is listed.
  const current = checks.checked === definition ? checks.issues : [];
  const errors = current.filter((i) => i.severity === 'error');
  const warnings = current.filter((i) => i.severity === 'warning');
  const lint = current.length - errors.length - warnings.length;

  const send = async (): Promise<void> => {
    setState({ kind: 'sending' });
    // A retry after a refused publish does no PUT, but the workflow is still the draft it left.
    let saved = state.kind === 'failed' && state.saved;
    let offline = state.kind === 'failed' && state.offline;
    try {
      // The handler goes first, so failures never route to a workflow that isn't there yet.
      if (undo !== null && undo.save.kind === 'save') {
        const { key, write, handler } = undo.save;
        const done = handlerDone?.key === key ? handlerDone.stage : null;
        if (done === null && write !== 'none') {
          // A create that went out earlier in this dialog left a workflow to update instead.
          await handlerWrites.save(
            undo.handlerId,
            handler,
            write === 'create' && handlerDone === null,
          );
          setHandlerDone({ key, stage: 'stored' });
        }
        if (done !== 'published') {
          await handlerWrites.publish(undo.handlerId);
          setHandlerDone({ key, stage: 'published' });
        }
      }
      if (changes.length > 0) {
        const workflow = await saveDraft.mutateAsync(definition);
        saved = true;
        offline = workflow.status === 'draft';
        props.onSaved(definition);
      }
      const workflow = await publish.mutateAsync({ kind: 'publish' });
      setState({ kind: 'idle' });
      props.onPublished(workflow);
    } catch (error) {
      setState({ kind: 'failed', error, saved, offline });
    }
  };

  return (
    <FormDialog
      open={props.open}
      title="Publish workflow"
      description="Publishing makes this definition the version that triggers and hooks run. Runs already started keep the definition they started with."
      submit={state.kind === 'sending' ? 'Publishing…' : 'Publish'}
      submitDisabled={block !== null || state.kind === 'sending'}
      returnFocus
      onCancel={() => {
        // The save and publish can't be called back once sent; the dialog stays to say how they end.
        if (state.kind === 'sending') return;
        setState({ kind: 'idle' });
        props.onCancel();
      }}
      onSubmit={() => {
        if (block === null && state.kind !== 'sending') void send();
      }}
    >
      {block !== null && <p className="m-0 text-sm font-medium">{block}</p>}
      {checks.status === 'unavailable' && (
        <p className="m-0 text-sm">
          This server doesn&apos;t offer checks before publishing. If publish refuses the
          definition, your edits stay saved as the draft.
        </p>
      )}
      {errors.length > 0 && (
        <section aria-label="Blocks publish" className="grid gap-1 text-sm">
          <h3 className="m-0 text-sm">{`Blocks publish (${String(errors.length)})`}</h3>
          <ul className="m-0 pl-5">
            {errors.map((i) => (
              <li key={i.key}>{`${i.message} (${whereOf(i)})`}</li>
            ))}
          </ul>
        </section>
      )}
      {warnings.length > 0 && (
        <section aria-label="Warnings" className="grid gap-1 text-sm">
          <h3 className="m-0 text-sm">{`Publish allows these, but check them (${String(warnings.length)})`}</h3>
          <ul className="m-0 pl-5">
            {warnings.map((i) => (
              <li key={i.key}>{`${i.message} (${whereOf(i)})`}</li>
            ))}
          </ul>
        </section>
      )}
      {lint > 0 && (
        <p className="m-0 text-sm text-fg-muted">
          {`${String(lint)} ${lint === 1 ? 'suggestion' : 'suggestions'} in the Issues list. Publish doesn't check these.`}
        </p>
      )}
      {undo?.save.kind === 'save' && (
        <p className="m-0 text-sm">
          {`Saves and publishes the undo handler ${undo.handlerId} first, with this workflow's undos.`}
        </p>
      )}
      {changes.length === 0 ? (
        <p className="m-0 text-sm">
          {undo?.save.kind === 'save'
            ? 'No other changes since the saved definition.'
            : 'No changes since the saved definition.'}
        </p>
      ) : (
        // The diff names raw paths such as nodes.is_large.params; the Simple view tucks it away (#786).
        <TechnicalDetails about="changes since the saved definition">
          <div className="max-h-48 overflow-auto">
            <JsonDiff
              rows={changes}
              caption={`Changes since the saved definition (${String(changes.length)})`}
              beforeLabel="Saved"
              afterLabel="This edit"
            />
          </div>
        </TechnicalDetails>
      )}
      {props.badges !== undefined && (
        <IdempotencySummary
          badges={props.badges}
          nameOf={(id) => {
            const name = props.stepNames?.[id];
            return name === undefined || name === '' ? id : `${name} (${id})`;
          }}
        />
      )}
      <PublishEstimate
        definition={definition}
        limitsEnforced={limitsEnforced(boot)}
        {...(boot?.step_ceiling === undefined ? {} : { stepCeiling: boot.step_ceiling })}
        {...(cost === undefined ? {} : { cost })}
      />
      <Narration
        definition={definition}
        names={props.names}
        heading="What the published workflow will do"
        level={3}
      />
      {state.kind === 'failed' && (
        <>
          {state.saved && (
            <p className="m-0 text-sm font-medium">
              Your edits are saved as the draft, but they aren&apos;t published.
              {state.offline &&
                ' Until a publish succeeds, this workflow is a draft and refuses triggers and hooks.'}
            </p>
          )}
          <ErrorBanner error={state.error} />
        </>
      )}
    </FormDialog>
  );
}
