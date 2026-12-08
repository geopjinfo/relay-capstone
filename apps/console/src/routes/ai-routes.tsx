import { useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import type { RouteVersion } from '../api/ai-settings.js';
import {
  checkDraft,
  describeChanges,
  draftOf,
  emptyStep,
  MAX_TIMEOUT_S,
  MIN_TIMEOUT_S,
  moveStep,
  refusedStep,
  ROUTE_MAX_STEPS,
  sortRoutes,
  stepDetail,
  stepLabel,
  type ConnectionName,
  type DraftProblem,
  type RouteDraft,
  type StepDraft,
} from '../app/ai-routes.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { Time } from '../components/time.js';
import {
  useAiRoutes,
  useProviderConnections,
  useRouteHistory,
  useStructuredModels,
  type ProviderConnection,
} from '../hooks/use-ai-settings.js';
import {
  isForbidden,
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

const HINT = 'm-0 text-sm text-fg-muted';
const PROBLEM = 'm-0 text-sm text-danger-text';

function refusal(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.code !== null ? error.message : fallback;
}

/** Names a connection by provider when this page can list them, else by the id's start. */
function namer(connections: readonly ProviderConnection[] | undefined): ConnectionName {
  return (connectionId) => {
    const found = connections?.find((c) => c.id === connectionId);
    return found === undefined ? `connection ${connectionId.slice(0, 8)}` : found.provider;
  };
}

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
  problem: string | null;
  onChange: (step: StepDraft) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}): JSX.Element {
  const { id, index, step } = props;
  const models = useStructuredModels(step.connectionId);
  const base = `${id}-step-${String(step.key)}`;
  const n = String(index + 1);
  const invalid =
    props.problem === null
      ? {}
      : { 'aria-invalid': true as const, 'aria-describedby': `${base}-problem` };
  // A saved model stays choosable while the list loads, or if the connection dropped it.
  const choices =
    step.model !== '' && !(models.data ?? []).includes(step.model)
      ? [step.model, ...(models.data ?? [])]
      : (models.data ?? []);
  return (
    <li>
      <fieldset className="m-0 grid gap-2 rounded-sm border border-border p-3">
        <legend className="px-1 font-medium">Step {n}</legend>
        <label className={SETTINGS_LABEL}>
          Connection
          <select
            className={SETTINGS_INPUT}
            value={step.connectionId}
            {...invalid}
            onChange={(e) => {
              props.onChange({ ...step, connectionId: e.target.value, model: '' });
            }}
          >
            <option value="">Choose a connection</option>
            {props.connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.provider}
                {c.enabled ? '' : ' (off)'}
              </option>
            ))}
          </select>
        </label>
        <label className={SETTINGS_LABEL}>
          Model
          <select
            className={SETTINGS_INPUT}
            value={step.model}
            disabled={step.connectionId === ''}
            {...invalid}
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
            className={SETTINGS_INPUT}
            inputMode="decimal"
            value={step.timeoutSeconds}
            aria-description={`${String(MIN_TIMEOUT_S)} to ${String(MAX_TIMEOUT_S)}`}
            {...invalid}
            onChange={(e) => {
              props.onChange({ ...step, timeoutSeconds: e.target.value });
            }}
          />
        </label>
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
            {props.problem}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={index === 0}
            aria-label={`Move step ${n} up`}
            onClick={() => {
              props.onMove(-1);
            }}
          >
            Move up
          </Button>
          <Button
            variant="secondary"
            disabled={index === props.count - 1}
            aria-label={`Move step ${n} down`}
            onClick={() => {
              props.onMove(1);
            }}
          >
            Move down
          </Button>
          <Button
            variant="secondary"
            disabled={props.count === 1}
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

/** Where a refusal from the api shows: on its step when it names one, else above Save. */
function problemFromError(error: unknown): DraftProblem {
  const message = refusal(error, 'Could not save the route. Try again.');
  const index = error instanceof ApiError ? refusedStep(message) : null;
  return index === null ? { field: 'steps', message } : { field: 'step', index, message };
}

function RouteEditor(props: {
  route: RouteVersion | null;
  connections: readonly ProviderConnection[];
  save: ReturnType<typeof useAiRoutes>['save'];
  onSaved: (summary: string[]) => void;
  onCancel: () => void;
  name: ConnectionName;
}): JSX.Element {
  const id = useId();
  const [draft, setDraft] = useState<RouteDraft>(() => draftOf(props.route));
  const [problem, setProblem] = useState<DraftProblem | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editing = props.route !== null;
  const setSteps = (steps: StepDraft[]) => {
    setDraft((d) => ({ ...d, steps }));
  };

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    setConflict(null);
    const checked = checkDraft(draft, props.route?.version ?? null);
    if (!checked.ok) {
      setProblem(checked.problem);
      return;
    }
    setProblem(null);
    props.save.mutate(
      { alias: checked.alias, input: checked.input },
      {
        onSuccess: (change) => {
          props.onSaved([
            `Saved ${change.route.alias} as version ${String(change.route.version)}.`,
            ...describeChanges(change, props.name),
          ]);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.code === 'route_version_conflict') {
            setConflict(
              'Someone saved this route while you were editing. Cancel to see their version, then edit again.',
            );
            return;
          }
          setProblem(problemFromError(error));
        },
      },
    );
  }

  const stepProblem = (index: number) =>
    problem?.field === 'step' && problem.index === index ? problem.message : null;
  return (
    <form
      aria-labelledby={`${id}-title`}
      className={`${SETTINGS_CARD} grid gap-3`}
      noValidate
      onSubmit={submit}
    >
      <h3 id={`${id}-title`} ref={heading} className="m-0 text-base">
        {editing ? `Edit ${draft.name}` : 'New route'}
      </h3>
      <p className={HINT}>
        A call naming the route tries its steps in order. Only models with structured output can be
        a step.
      </p>
      <label className={SETTINGS_LABEL}>
        Name
        <input
          className={SETTINGS_INPUT}
          value={draft.name}
          readOnly={editing}
          autoComplete="off"
          aria-description="Lowercase letters, digits and hyphens, starting with a letter"
          {...(problem?.field === 'name'
            ? { 'aria-invalid': true, 'aria-describedby': `${id}-name-problem` }
            : {})}
          onChange={(e) => {
            setDraft((d) => ({ ...d, name: e.target.value }));
          }}
        />
      </label>
      {problem?.field === 'name' && (
        <p id={`${id}-name-problem`} className={PROBLEM}>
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
            problem={stepProblem(index)}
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
      {problem?.field === 'steps' && (
        <p role="alert" className={PROBLEM}>
          {problem.message}
        </p>
      )}
      {problem?.field === 'step' && (
        <p role="alert" className={PROBLEM}>
          {problem.message}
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
        <Button variant="secondary" onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function RouteCard(props: {
  route: RouteVersion;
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
  const [editing, setEditing] = useState<RouteVersion | 'new' | null>(null);
  const [retiring, setRetiring] = useState<RouteVersion | null>(null);
  const [said, setSaid] = useState<string[]>([]);
  const name = namer(props.connections);
  if (isForbidden(routes.error) || routes.data === undefined)
    return (
      <SettingsReadState
        query={routes}
        forbidden="Only workspace members can see routes."
        unavailable="Routes are unavailable in this environment."
      />
    );
  const list = sortRoutes(routes.data);
  return (
    <>
      <p role="status" className="m-0 grid gap-1 empty:hidden">
        {said.map((line) => (
          <span key={line} className="block">
            {line}
          </span>
        ))}
      </p>
      {retire.isError && (
        <p role="alert" className={PROBLEM}>
          Could not retire the route. {refusal(retire.error, 'Try again.')}
        </p>
      )}
      {editing !== null && props.connections !== undefined ? (
        <RouteEditor
          key={editing === 'new' ? 'new' : `${editing.alias}@${String(editing.version)}`}
          route={editing === 'new' ? null : editing}
          connections={props.connections}
          save={save}
          name={name}
          onSaved={(summary) => {
            setSaid(summary);
            setEditing(null);
          }}
          onCancel={() => {
            setEditing(null);
          }}
        />
      ) : (
        props.writable && (
          <div>
            <Button
              onClick={() => {
                setSaid([]);
                setEditing('new');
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
              name={name}
              writable={props.writable && props.connections !== undefined}
              onEdit={() => {
                setSaid([]);
                setEditing(route);
              }}
              onRetire={() => {
                setRetiring(route);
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
  if (connections.data === undefined && !connections.isError)
    return <SettingsReadState query={connections} />;
  return <RouteList writable connections={connections.data} />;
}

/**
 * Admin > AI > Routes (REQ-415). Members read the routes; admins, who can also list the
 * connections a step picks from, edit and retire them.
 */
export function AiRoutes(props: { writable: boolean }): JSX.Element {
  return props.writable ? <AdminRoutes /> : <RouteList writable={false} connections={undefined} />;
}
