import { useCallback, useEffect, useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import type { AiRouteGate } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import type { RouteVersion } from '../api/ai-settings.js';
import {
  checkDraft,
  connectionNamer,
  describeChanges,
  describeCache,
  describeRequires,
  draftOf,
  emptyStep,
  GATE_CODES,
  gateProof,
  gateRunLabel,
  gateRuns,
  MAX_TIMEOUT_S,
  MIN_TIMEOUT_S,
  moveStep,
  refusedStep,
  requiresOf,
  requiresText,
  ROUTE_MAX_STEPS,
  sortRoutes,
  stepDetail,
  stepLabel,
  type ConnectionName,
  type DraftProblem,
  type GateChoice,
  type RouteDraft,
  type StepDraft,
  type StepPart,
} from '../app/ai-routes.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { Time } from '../components/time.js';
import {
  useAiRoutes,
  useProviderConnections,
  useRouteGates,
  useRouteHistory,
  useStructuredModels,
  type ProviderConnection,
} from '../hooks/use-ai-settings.js';
import { useEvalRuns } from '../hooks/use-evals.js';
import { evalSuitesEnabled, useBootFlagsQuery } from '../hooks/use-profile.js';
import {
  isForbidden,
  refusal,
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

const HINT = 'm-0 text-sm text-fg-muted';
const PROBLEM = 'm-0 text-sm text-danger-text';

const fieldId = (base: string, part: StepPart) => `${base}-${part}`;

function Steps(props: { route: RouteVersion; name: ConnectionName }): JSX.Element {
  if (props.route.steps.length === 0) return <p className="m-0">No steps: the route is retired.</p>;
  return (
    <ol className="m-0 grid gap-1 pl-5">
      {props.route.steps.map((step) => (
        <li key={`${step.connectionId}/${step.model}`}>
          <span className="font-mono text-sm">{stepLabel(step, props.name)}</span>
          <span className="text-fg-muted">: {stepDetail(step)}</span>
        </li>
      ))}
    </ol>
  );
}

function History(props: { alias: string; name: ConnectionName }): JSX.Element {
  const history = useRouteHistory(props.alias, true);
  if (history.data === undefined) return <SettingsReadState query={history} />;
  return (
    <ol className="m-0 grid list-none gap-2 p-0" aria-label={`Versions of ${props.alias}`}>
      {history.data.versions.map((version) => (
        <li key={version.version} className="grid gap-1">
          <p className="m-0 text-sm">
            Version {version.version}
            {version.retired ? ', retired' : ''}, <Time value={version.createdAt} />
          </p>
          <Steps route={version} name={props.name} />
        </li>
      ))}
    </ol>
  );
}

function StepRow(props: {
  id: string;
  index: number;
  count: number;
  step: StepDraft;
  connections: readonly ProviderConnection[];
  name: ConnectionName;
  problem: { part: StepPart | null; message: string } | null;
  onChange: (step: StepDraft) => void;
  locked: boolean;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}): JSX.Element {
  const { id, index, step } = props;
  const models = useStructuredModels(step.connectionId);
  const base = stepBase(id, step.key);
  const n = String(index + 1);
  // Only the control the problem is about is marked; a problem about the whole step marks none.
  const invalid = (part: StepPart, hint?: string) =>
    props.problem?.part === part
      ? {
          'aria-invalid': true,
          'aria-describedby': [`${base}-problem`, hint].filter((x) => x !== undefined).join(' '),
        }
      : hint === undefined
        ? {}
        : { 'aria-describedby': hint };
  const known = props.connections.some((c) => c.id === step.connectionId);
  // A saved model stays choosable while the list loads, or if the connection dropped it.
  const choices =
    step.model !== '' && !(models.data ?? []).includes(step.model)
      ? [step.model, ...(models.data ?? [])]
      : (models.data ?? []);
  return (
    <li>
      <fieldset className="m-0 grid gap-2 rounded-control border border-border p-3">
        <legend className="px-1 font-medium">Step {n}</legend>
        <label className={SETTINGS_LABEL}>
          Connection
          <select
            id={fieldId(base, 'connection')}
            className={SETTINGS_INPUT}
            value={step.connectionId}
            {...invalid('connection')}
            onChange={(e) => {
              props.onChange({ ...step, connectionId: e.target.value, model: '' });
            }}
          >
            <option value="">Choose a connection</option>
            {step.connectionId !== '' && !known && (
              <option value={step.connectionId}>{props.name(step.connectionId)} (removed)</option>
            )}
            {props.connections.map((c) => (
              <option key={c.id} value={c.id}>
                {props.name(c.id)}
                {c.enabled ? '' : ' (off)'}
              </option>
            ))}
          </select>
        </label>
        <label className={SETTINGS_LABEL}>
          Model
          <select
            id={fieldId(base, 'model')}
            className={SETTINGS_INPUT}
            value={step.model}
            disabled={step.connectionId === ''}
            {...invalid('model')}
            onChange={(e) => {
              props.onChange({ ...step, model: e.target.value });
            }}
          >
            <option value="">
              {models.isPending && step.connectionId !== '' ? 'Loading models…' : 'Choose a model'}
            </option>
            {choices.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
        </label>
        {models.isError && (
          <p className={PROBLEM}>
            Could not load this connection&apos;s models. {refusal(models.error, 'Try again.')}
          </p>
        )}
        {models.data?.length === 0 && (
          <p className={HINT}>This connection has no model with structured output.</p>
        )}
        <label className={SETTINGS_LABEL}>
          Timeout in seconds
          <input
            id={fieldId(base, 'timeout')}
            className={SETTINGS_INPUT}
            inputMode="decimal"
            value={step.timeoutSeconds}
            {...invalid('timeout', `${base}-timeout-hint`)}
            onChange={(e) => {
              props.onChange({ ...step, timeoutSeconds: e.target.value });
            }}
          />
        </label>
        <p id={`${base}-timeout-hint`} className={HINT}>
          {MIN_TIMEOUT_S} to {MAX_TIMEOUT_S} seconds
        </p>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={step.fallback}
            onChange={(e) => {
              props.onChange({ ...step, fallback: e.target.checked });
            }}
          />
          If this step fails, try the next one
        </label>
        {props.problem !== null && (
          <p id={`${base}-problem`} className={PROBLEM}>
            {props.problem.message}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={props.locked || index === 0}
            aria-label={`Move up step ${n}`}
            onClick={() => {
              props.onMove(-1);
            }}
          >
            Move up
          </Button>
          <Button
            variant="secondary"
            disabled={props.locked || index === props.count - 1}
            aria-label={`Move down step ${n}`}
            onClick={() => {
              props.onMove(1);
            }}
          >
            Move down
          </Button>
          <Button
            variant="secondary"
            disabled={props.locked || props.count === 1}
            aria-label={`Remove step ${n}`}
            onClick={props.onRemove}
          >
            Remove
          </Button>
        </div>
      </fieldset>
    </li>
  );
}

const stepBase = (id: string, key: number) => `${id}-step-${String(key)}`;

/** Focuses the element after the render that follows the request, so it exists and shows. */
function useFocusAfterCommit(target: { id: string } | null): void {
  useEffect(() => {
    if (target !== null) document.getElementById(target.id)?.focus();
  }, [target]);
}

/** Where a refusal from the api shows: on its step when it names one, else above Save. */
function problemFromError(error: unknown): DraftProblem {
  const message = refusal(error, 'Could not save the route. Try again.');
  if (error instanceof ApiError && error.code !== null && GATE_CODES.has(error.code)) {
    return { field: 'gate', message };
  }
  // REQ-422: a zero-retention route can't take the cache, so the refusal sits on the cache box.
  if (error instanceof ApiError && error.code === 'route_cache_zero_retention') {
    return { field: 'cache', message };
  }
  const at =
    error instanceof ApiError && error.code === 'invalid_route_step' ? refusedStep(message) : null;
  return at === null ? { field: 'steps', message } : { field: 'step', ...at, message };
}

/**
 * A gated route's change (REQ-501): the two eval runs it is scored on, or a reason to save it
 * without them. The new steps are scored on another route first, since a version saved here is
 * live at once.
 */
function GateFields(props: {
  id: string;
  alias: string;
  version: number;
  gate: AiRouteGate;
  choice: GateChoice;
  onChange: (next: GateChoice) => void;
  problem: string | null;
  locked: boolean;
  /** Bringing back a retired route: no run can be pinned to a retirement version. */
  retired: boolean;
}): JSX.Element {
  const runs = useEvalRuns(props.gate.suite);
  const { base, head } = gateRuns(runs.data?.runs ?? [], props.alias, props.version);
  const { choice, onChange } = props;
  // The list polls and keeps only the newest runs, so a pick can drop out of it; it is cleared
  // rather than sent unseen.
  const dropped =
    runs.data !== undefined &&
    choice.mode === 'evidence' &&
    ((choice.base !== '' && !base.some((r) => r.id === choice.base)) ||
      (choice.head !== '' && !head.some((r) => r.id === choice.head)));
  useEffect(() => {
    if (!dropped) return;
    onChange({
      mode: 'evidence',
      base: base.some((r) => r.id === choice.base) ? choice.base : '',
      head: head.some((r) => r.id === choice.head) ? choice.head : '',
    });
  }, [dropped, choice, base, head, onChange]);
  const empty = runs.isPending ? 'Loading runs…' : 'No finished run yet';
  const ids = {
    legend: `${props.id}-gate`,
    base: `${props.id}-gate-base`,
    head: `${props.id}-gate-head`,
    reason: `${props.id}-gate-reason`,
    problem: `${props.id}-gate-problem`,
  };
  const invalid =
    props.problem === null ? {} : { 'aria-invalid': true, 'aria-describedby': ids.problem };
  return (
    <fieldset aria-labelledby={ids.legend} className="m-0 grid gap-2 border-0 p-0">
      <legend id={ids.legend} className="p-0 text-sm font-semibold">
        Eval gate
      </legend>
      <p className={HINT}>
        Changes to {props.alias} are scored on the <code>{props.gate.suite}</code> eval suite, and a
        pass-rate drop of more than {props.gate.max_drop_points} points is refused.{' '}
        {props.retired
          ? 'A retired version has no eval runs, so bringing it back needs a reason.'
          : 'Run the suite on a route with the new steps first, such as a copy of this one.'}
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={ids.legend}
          checked={choice.mode === 'evidence'}
          disabled={props.locked || props.retired}
          onChange={() => {
            props.onChange({ mode: 'evidence', base: '', head: '' });
          }}
        />
        Score this change on two eval runs
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={ids.legend}
          checked={choice.mode === 'override'}
          disabled={props.locked}
          onChange={() => {
            props.onChange({ mode: 'override', reason: '' });
          }}
        />
        Save without the gate, giving a reason
      </label>
      {runs.isError && (
        <p role="alert" className={PROBLEM}>
          Could not load the suite&apos;s runs. {refusal(runs.error, 'Try again.')}
        </p>
      )}
      {choice.mode === 'evidence' ? (
        <>
          <label className={SETTINGS_LABEL}>
            Run on version {props.version}
            <select
              id={ids.base}
              className={SETTINGS_INPUT}
              value={choice.base}
              disabled={props.locked}
              {...invalid}
              onChange={(e) => {
                props.onChange({ ...choice, base: e.target.value });
              }}
            >
              <option value="">{base.length === 0 ? empty : 'Choose a run'}</option>
              {base.map((r) => (
                <option key={r.id} value={r.id}>
                  {gateRunLabel(r)}
                </option>
              ))}
            </select>
          </label>
          <label className={SETTINGS_LABEL}>
            Run on the new steps
            <select
              id={ids.head}
              className={SETTINGS_INPUT}
              value={choice.head}
              disabled={props.locked}
              {...invalid}
              onChange={(e) => {
                props.onChange({ ...choice, head: e.target.value });
              }}
            >
              <option value="">{head.length === 0 ? empty : 'Choose a run'}</option>
              {head.map((r) => (
                <option key={r.id} value={r.id}>
                  {gateRunLabel(r)}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : (
        <label className={SETTINGS_LABEL}>
          Why save without the gate
          <textarea
            id={ids.reason}
            className={SETTINGS_INPUT}
            value={choice.reason}
            maxLength={500}
            rows={2}
            disabled={props.locked}
            {...invalid}
            onChange={(e) => {
              props.onChange({ mode: 'override', reason: e.target.value });
            }}
          />
        </label>
      )}
      {props.problem !== null && (
        <p id={ids.problem} role="alert" tabIndex={-1} className={PROBLEM}>
          {props.problem}
        </p>
      )}
    </fieldset>
  );
}

function regionOf(value: string): '' | 'eu' | 'us' {
  return value === 'eu' || value === 'us' ? value : '';
}

function RouteEditor(props: {
  route: RouteVersion | null;
  /** The route's eval gate, when it has one and this change replaces a version. */
  gate: AiRouteGate | null;
  taken: ReadonlySet<string>;
  connections: readonly ProviderConnection[];
  save: ReturnType<typeof useAiRoutes>['save'];
  onSaved: (summary: string[]) => void;
  onCancel: () => void;
  /** A gate refusal means the console's copy of the gates is behind, so it reads them again. */
  onGateRefusal: () => void;
  name: ConnectionName;
}): JSX.Element {
  const id = useId();
  const [draft, setDraft] = useState<RouteDraft>(() => draftOf(props.route));
  const [problem, setProblem] = useState<DraftProblem | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [choice, setChoice] = useState<GateChoice>(() =>
    props.route?.retired === true
      ? { mode: 'override', reason: '' }
      : { mode: 'evidence', base: '', head: '' },
  );
  const editing = props.route !== null;
  const gated = props.gate !== null && props.route !== null;
  // A gate refusal for a route the console thought ungated shows above Save, not in a missing group.
  const generalProblem =
    problem !== null &&
    (problem.field === 'steps' || problem.field === 'step' || (problem.field === 'gate' && !gated))
      ? problem.message
      : null;
  const onGateChange = useCallback((next: GateChoice) => {
    setChoice(next);
    setProblem((p) => (p?.field === 'gate' ? null : p));
  }, []);
  const [focusOn, setFocusOn] = useState<{ id: string } | null>(null);
  useFocusAfterCommit(focusOn);
  // The refusal moves into the gate group once a re-read shows the gate, and focus follows it.
  const gateProblemShown = gated && problem?.field === 'gate';
  useEffect(() => {
    if (gateProblemShown) document.getElementById(`${id}-gate-problem`)?.focus();
  }, [gateProblemShown, id]);
  const setSteps = (steps: StepDraft[]) => {
    setDraft((d) => ({ ...d, steps }));
  };
  // Moves focus to the control a problem is about, so a keyboard user lands on what to fix.
  const show = (next: DraftProblem) => {
    setProblem(next);
    let target =
      next.field === 'name'
        ? `${id}-name`
        : next.field === 'cache'
          ? `${id}-cache`
          : next.field === 'gate' && gated
            ? `${id}-gate-problem`
            : `${id}-problem`;
    if (next.field === 'step') {
      const step = draft.steps[next.index];
      if (step !== undefined) target = fieldId(stepBase(id, step.key), next.part ?? 'connection');
    }
    setFocusOn({ id: target });
  };

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    setConflict(null);
    const checked = checkDraft(
      draft,
      props.route?.version ?? null,
      props.taken,
      (connectionId) => props.connections.find((c) => c.id === connectionId)?.dataControls,
    );
    if (!checked.ok) {
      show(checked.problem);
      return;
    }
    let input = checked.input;
    if (gated) {
      const proof = gateProof(choice);
      if (!proof.ok) {
        show({ field: 'gate', message: proof.message });
        return;
      }
      input = { ...input, ...proof.proof };
    }
    setProblem(null);
    props.save.mutate(
      { alias: checked.alias, input },
      {
        onSuccess: (change) => {
          const requirement = describeRequires(props.route?.requires, change.route.requires);
          const cache = describeCache(
            props.route?.cache === true && !props.route.retired,
            change.route.cache === true,
          );
          props.onSaved([
            `Saved ${change.route.alias} as version ${String(change.route.version)}.`,
            ...describeChanges(change, props.name),
            ...(requirement === null ? [] : [requirement]),
            ...(cache === null ? [] : [cache]),
          ]);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.code === 'route_version_conflict') {
            // The list reloads on a conflict, so Cancel shows the other version.
            setConflict(
              editing
                ? 'Someone saved this route while you were editing. Cancel to see their version, then edit again.'
                : `Someone just made a route named ${checked.alias}. Cancel to see it, then edit it instead.`,
            );
            return;
          }
          const next = problemFromError(error);
          if (next.field === 'gate') props.onGateRefusal();
          show(next);
        },
      },
    );
  }

  const stepProblem = (index: number) =>
    problem?.field === 'step' && problem.index === index
      ? { part: problem.part, message: problem.message }
      : null;
  const title =
    props.route === null
      ? 'New route'
      : props.route.retired
        ? `Bring back ${draft.name}`
        : `Edit ${draft.name}`;
  return (
    <form
      aria-labelledby={`${id}-title`}
      className={`${SETTINGS_CARD} grid gap-3`}
      noValidate
      onSubmit={submit}
    >
      <h3 id={`${id}-title`} className="m-0 text-base">
        {title}
      </h3>
      <p className={HINT}>
        A call naming the route tries its steps in order. Only models with structured output can be
        a step.
      </p>
      <label className={SETTINGS_LABEL}>
        Name
        <input
          id={`${id}-name`}
          className={SETTINGS_INPUT}
          value={draft.name}
          readOnly={editing}
          autoComplete="off"
          {...(problem?.field === 'name'
            ? { 'aria-invalid': true, 'aria-describedby': `${id}-name-problem ${id}-name-hint` }
            : { 'aria-describedby': `${id}-name-hint` })}
          onChange={(e) => {
            setDraft((d) => ({ ...d, name: e.target.value }));
          }}
        />
      </label>
      <p id={`${id}-name-hint`} className={HINT}>
        Lowercase letters, digits and hyphens, starting with a letter
      </p>
      {problem?.field === 'name' && (
        <p id={`${id}-name-problem`} role="alert" className={PROBLEM}>
          {problem.message}
        </p>
      )}
      <fieldset className="m-0 grid gap-2 border-0 p-0">
        <legend className="mb-1 text-sm font-medium">Data requirements</legend>
        <p id={`${id}-requires-hint`} className={HINT}>
          Every step's connection must meet these, as the gateway operator marked it.
        </p>
        <label className={SETTINGS_LABEL}>
          Region
          <select
            className={SETTINGS_INPUT}
            value={draft.requires?.region ?? ''}
            aria-describedby={`${id}-requires-hint`}
            onChange={(e) => {
              const region = regionOf(e.target.value);
              setDraft((d) => ({
                ...d,
                requires: requiresOf(region, d.requires?.zeroRetention === true),
              }));
            }}
          >
            <option value="">Any region</option>
            <option value="eu">EU only</option>
            <option value="us">United States only</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={draft.requires?.zeroRetention === true}
            aria-describedby={`${id}-requires-hint`}
            onChange={(e) => {
              const keep = e.target.checked;
              setDraft((d) => ({ ...d, requires: requiresOf(d.requires?.region ?? '', keep) }));
            }}
          />
          No data retention
        </label>
      </fieldset>
      <label className="flex items-center gap-2 text-sm">
        <input
          id={`${id}-cache`}
          type="checkbox"
          checked={draft.cache === true}
          {...(problem?.field === 'cache'
            ? { 'aria-invalid': true, 'aria-describedby': `${id}-cache-problem ${id}-cache-hint` }
            : { 'aria-describedby': `${id}-cache-hint` })}
          onChange={(e) => {
            const cache = e.target.checked;
            setDraft((d) => ({ ...d, cache }));
            // Either change answers the refusal, so it doesn't stay on a box that's now fine.
            setProblem((p) => (p?.field === 'cache' ? null : p));
          }}
        />
        Answer repeat calls from the cache
      </label>
      <p id={`${id}-cache-hint`} className={HINT}>
        Only calls at temperature 0 from workflows that also turned the cache on, never a repair.
        Each version keeps its own answers. Not for a route that needs no data retention.
      </p>
      {problem?.field === 'cache' && (
        <p id={`${id}-cache-problem`} role="alert" className={PROBLEM}>
          {problem.message}
        </p>
      )}
      <ol className="m-0 grid list-none gap-2 p-0" aria-label="Steps">
        {draft.steps.map((step, index) => (
          <StepRow
            key={step.key}
            id={id}
            index={index}
            count={draft.steps.length}
            step={step}
            connections={props.connections}
            name={props.name}
            problem={stepProblem(index)}
            // A refusal names steps in the order sent, so the order holds while a save is out.
            locked={props.save.isPending}
            onChange={(next) => {
              setSteps(draft.steps.map((s, i) => (i === index ? next : s)));
            }}
            onMove={(by) => {
              setSteps(moveStep(draft.steps, index, by));
            }}
            onRemove={() => {
              setSteps(draft.steps.filter((_, i) => i !== index));
            }}
          />
        ))}
      </ol>
      <div>
        <Button
          variant="secondary"
          disabled={draft.steps.length >= ROUTE_MAX_STEPS}
          onClick={() => {
            setSteps([...draft.steps, emptyStep()]);
          }}
        >
          Add a step
        </Button>
      </div>
      {props.gate !== null && props.route !== null && (
        <GateFields
          id={id}
          alias={props.route.alias}
          version={props.route.version}
          gate={props.gate}
          choice={choice}
          onChange={onGateChange}
          problem={problem?.field === 'gate' ? problem.message : null}
          locked={props.save.isPending}
          retired={props.route.retired}
        />
      )}
      {generalProblem !== null && (
        <p id={`${id}-problem`} role="alert" tabIndex={-1} className={PROBLEM}>
          {generalProblem}
        </p>
      )}
      {conflict !== null && (
        <p role="alert" className={PROBLEM}>
          {conflict}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={props.save.isPending}>
          {props.save.isPending ? 'Saving…' : 'Save route'}
        </Button>
        <Button variant="secondary" disabled={props.save.isPending} onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function RouteCard(props: {
  route: RouteVersion;
  gate: AiRouteGate | null;
  name: ConnectionName;
  writable: boolean;
  onEdit: () => void;
  onRetire: () => void;
}): JSX.Element {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { route } = props;
  return (
    <li>
      <article aria-labelledby={`${id}-title`} className={SETTINGS_CARD}>
        <h3 id={`${id}-title`} className="m-0 font-mono text-base">
          {route.alias}
        </h3>
        <p className="m-0 text-sm text-fg-muted">
          Version {route.version}
          {route.retired ? ', retired: calls naming it are refused' : ''}
        </p>
        {props.gate !== null && (
          <p className="m-0 text-sm text-fg-muted">
            Changes are scored on the <code>{props.gate.suite}</code> eval suite and may lose at
            most {props.gate.max_drop_points} points.
          </p>
        )}
        {requiresText(route.requires) !== 'None' && (
          <p className="m-0 text-sm">Data requirements: {requiresText(route.requires)}</p>
        )}
        {route.cache === true && (
          <p className="m-0 text-sm">Repeat calls may be answered from the cache.</p>
        )}
        <Steps route={route} name={props.name} />
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            aria-expanded={open}
            aria-controls={`${id}-history`}
            onClick={() => {
              setOpen((o) => !o);
            }}
          >
            {open ? 'Hide history' : 'Show history'}
          </Button>
          {props.writable && (
            <Button variant="secondary" onClick={props.onEdit}>
              {route.retired ? 'Bring back' : 'Edit'}
            </Button>
          )}
          {props.writable && !route.retired && (
            <Button variant="secondary" onClick={props.onRetire}>
              Retire
            </Button>
          )}
        </div>
        <div id={`${id}-history`} hidden={!open}>
          {open && <History alias={route.alias} name={props.name} />}
        </div>
      </article>
    </li>
  );
}

/** The route list and editor; connections are listed only for admins, who alone can edit. */
function RouteList(props: {
  writable: boolean;
  connections: readonly ProviderConnection[] | undefined;
}): JSX.Element {
  const { routes, save, retire } = useAiRoutes();
  const boot = useBootFlagsQuery();
  // Gates exist only where eval suites do (REQ-501); elsewhere every change saves ungated.
  const gates = useRouteGates(evalSuitesEnabled(boot.data));
  const gateOf = (alias: string): AiRouteGate | null => {
    const all = gates.data?.gates;
    return all !== undefined && Object.hasOwn(all, alias) ? (all[alias] ?? null) : null;
  };
  const [editing, setEditing] = useState<RouteVersion | 'new' | null>(null);
  const [retiring, setRetiring] = useState<RouteVersion | null>(null);
  const [said, setSaid] = useState<string[]>([]);
  const statusId = useId();
  const newButton = useRef<HTMLButtonElement>(null);
  const name = connectionNamer(props.connections);
  // Saving and retiring remove the control that had focus; the status line takes it once the
  // line has rendered (a mutation callback commits later than a click would).
  const [focusOn, setFocusOn] = useState<{ id: string } | null>(null);
  useFocusAfterCommit(focusOn);
  const focusStatus = () => {
    setFocusOn({ id: statusId });
  };
  const startEditing = (target: RouteVersion | 'new') => {
    setSaid([]);
    // A retire still in flight keeps its result; only a finished one's error is cleared.
    if (retire.isError) retire.reset();
    setEditing(target);
  };
  if (isForbidden(routes.error) || routes.data === undefined)
    return (
      <SettingsReadState
        query={routes}
        forbidden="Only workspace members can see routes."
        unavailable="Routes are unavailable in this environment."
      />
    );
  const list = sortRoutes(routes.data);
  const taken = new Set(list.map((r) => r.alias));
  return (
    <>
      <p id={statusId} role="status" tabIndex={-1} className="m-0 grid gap-1 empty:hidden">
        {said.map((line, i) => (
          // Two changes can read the same, so the position keys them.
          <span key={i} className="block">
            {line}
          </span>
        ))}
      </p>
      {gates.isError && (
        <p role="alert" className={PROBLEM}>
          Could not load the routes&apos; eval gates, so a gated change is refused until they load.{' '}
          {refusal(gates.error, 'Try again.')}
        </p>
      )}
      {retire.isError && (
        <p role="alert" className={PROBLEM}>
          Could not retire the route. {refusal(retire.error, 'Try again.')}
        </p>
      )}
      {editing !== null && props.connections !== undefined ? (
        <RouteEditor
          key={editing === 'new' ? 'new' : `${editing.alias}@${String(editing.version)}`}
          route={editing === 'new' ? null : editing}
          gate={editing === 'new' ? null : gateOf(editing.alias)}
          taken={taken}
          connections={props.connections}
          save={save}
          name={name}
          onSaved={(summary) => {
            setSaid(summary);
            setEditing(null);
            focusStatus();
          }}
          onGateRefusal={() => {
            void gates.refetch();
          }}
          onCancel={() => {
            setEditing(null);
            queueMicrotask(() => {
              newButton.current?.focus();
            });
          }}
        />
      ) : (
        props.writable && (
          <div>
            <Button
              ref={newButton}
              onClick={() => {
                startEditing('new');
              }}
            >
              New route
            </Button>
          </div>
        )
      )}
      {list.length === 0 ? (
        <p className="m-0">
          No routes yet. A route names an ordered chain of connection and model steps, so an AI step
          can ask for <code>fast</code> or <code>eu-only</code> instead of one model.
        </p>
      ) : (
        <ul className="m-0 grid gap-2 p-0" role="list">
          {list.map((route) => (
            <RouteCard
              key={route.alias}
              route={route}
              gate={gateOf(route.alias)}
              name={name}
              writable={props.writable}
              onEdit={() => {
                startEditing(route);
              }}
              onRetire={() => {
                // Not disabled while one is sent: the closed dialog hands focus back to it.
                if (!retire.isPending) setRetiring(route);
              }}
            />
          ))}
        </ul>
      )}
      <ConfirmDialog
        copy={
          retiring === null
            ? null
            : {
                title: `Retire ${retiring.alias}?`,
                description:
                  'Calls naming this route are refused from now on, pinned versions too. Saving it again brings it back as a new version.',
                confirm: 'Retire route',
                destructive: true,
              }
        }
        onCancel={() => {
          setRetiring(null);
        }}
        onConfirm={() => {
          if (retiring === null) return;
          const target = retiring;
          setRetiring(null);
          retire.mutate(
            { alias: target.alias, expectedVersion: target.version },
            {
              onSuccess: (change) => {
                setSaid([
                  `Retired ${change.route.alias} as version ${String(change.route.version)}.`,
                ]);
                focusStatus();
              },
            },
          );
        }}
      />
    </>
  );
}

function AdminRoutes(): JSX.Element {
  const { connections } = useProviderConnections();
  if (connections.isPending) return <SettingsReadState query={connections} />;
  // Without the connection list no step can be picked, so the routes are shown read-only.
  if (connections.data === undefined)
    return (
      <>
        <p className="m-0">Routes can&apos;t be changed until the connections load.</p>
        <SettingsReadState query={connections} />
        <RouteList writable={false} connections={undefined} />
      </>
    );
  return <RouteList writable connections={connections.data} />;
}

/**
 * Admin > AI > Routes (REQ-415). Members read the routes; admins, who can also list the
 * connections a step picks from, edit and retire them.
 */
export function AiRoutes(props: { writable: boolean }): JSX.Element {
  return props.writable ? <AdminRoutes /> : <RouteList writable={false} connections={undefined} />;
}
