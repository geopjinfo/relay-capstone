import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { Button } from '../components/button.js';
import { plainText } from '@relay/contract/narrate';
import {
  operationForm,
  pickOperation,
  pinIn,
  pinOf,
  searchOperations,
  type OperationSummary,
} from './call-operation.js';
import { useIntegration, useIntegrations } from '../hooks/use-integrations.js';
import { useFetchOperation, usePinnedOperation } from './use-operations.js';
import { FIELD_INPUT } from '../components/field.js';

// The picker reopens often while a step is edited; a minute-old list is fresh enough.
const PICKER_READ = { staleTime: 60_000 } as const;

/** The params a call_operation step pins, drawn by the picker instead of plain fields. */
export const PIN_PARAMS: ReadonlySet<string> = new Set([
  'integration',
  'version',
  'operation',
  'method',
]);

function OperationLine(props: { op: OperationSummary }): JSX.Element {
  const { op } = props;
  return (
    <span className="grid">
      <span>
        <code>{op.method.toUpperCase()}</code> <code>{plainText(op.path)}</code>
      </span>
      <span className="text-xs text-fg-muted">
        {plainText(op.description === undefined ? op.name : `${op.name}: ${op.description}`)}
      </span>
    </span>
  );
}

/**
 * Picks the operation a call_operation step calls (REQ-494): an imported integration, then one
 * of its current version's operations, pinned by version so a later import never changes the step.
 */
export function OperationPicker(props: {
  params: Readonly<Record<string, unknown>> | undefined;
  /** Called with an update that builds the new params from the step's latest ones. */
  onPick: (
    update: (params: Readonly<Record<string, unknown>> | undefined) => Record<string, unknown>,
  ) => void;
}): JSX.Element {
  const id = useId();
  const pin = pinIn(props.params);
  const [changing, setChanging] = useState(pin === null);
  const pinned = usePinnedOperation(pin);
  const list = useIntegrations({ ...PICKER_READ, enabled: changing });
  const [chosen, setChosen] = useState<string>(pin?.integration ?? '');
  const detail = useIntegration(chosen, { ...PICKER_READ, enabled: changing });
  // Only to say a newer import exists; the pinned version stays until someone picks again.
  const latest = useIntegration(pin?.integration ?? '', { ...PICKER_READ, enabled: !changing });
  const [query, setQuery] = useState('');
  const fetchOperation = useFetchOperation();
  const [picking, setPicking] = useState(false);
  const [failed, setFailed] = useState(false);
  // A read that lands after the step was closed or changed must not edit it.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // Each view's heading takes focus when the other view's button disappears under it.
  const heading = useRef<HTMLHeadingElement>(null);
  const switched = useRef(false);
  useEffect(() => {
    if (switched.current) heading.current?.focus();
  }, [changing]);
  const switchTo = (next: boolean): void => {
    switched.current = true;
    setChanging(next);
  };

  if (!changing && pin !== null) {
    const newer =
      latest.data !== undefined && latest.data.current_version > pin.version
        ? latest.data.current_version
        : null;
    return (
      <section aria-labelledby={`${id}-op`} className="grid gap-1 text-sm">
        <h4 id={`${id}-op`} ref={heading} tabIndex={-1} className="m-0 text-sm">
          Operation
        </h4>
        {pinned.data !== undefined ? (
          <OperationLine op={pinned.data} />
        ) : (
          <span>
            <code>{plainText(pin.method)}</code> <code>{plainText(pin.operation)}</code>
          </span>
        )}
        <p className="m-0 text-xs text-fg-muted">
          {`From ${plainText(pin.integration)}, version ${String(pin.version)}.`}
          {newer !== null && ` Version ${String(newer)} is the latest import.`}
        </p>
        {pinned.isError && (
          <p className="m-0 text-sm text-danger-text">
            This operation couldn’t be read. Publish refuses a step whose operation is gone.
          </p>
        )}
        <Button
          variant="secondary"
          className="justify-self-start px-2! py-0.5! text-xs"
          onClick={() => {
            switchTo(true);
          }}
        >
          Change operation
        </Button>
      </section>
    );
  }

  const integrations = list.data?.integrations ?? [];
  const results = detail.data === undefined ? [] : searchOperations(detail.data.operations, query);
  const pick = (op: OperationSummary): void => {
    if (detail.data === undefined || picking) return;
    const next = pinOf(detail.data.name, detail.data.current_version, op);
    setPicking(true);
    setFailed(false);
    // Its form decides which typed values the new operation keeps, so nothing changes without it.
    void fetchOperation(next)
      .then((full) => {
        if (!alive.current) return;
        const form = operationForm(full.params_schema);
        props.onPick((params) => pickOperation(params, next, form));
        setQuery('');
        switchTo(false);
      })
      .catch(() => {
        if (alive.current) setFailed(true);
      })
      .finally(() => {
        if (alive.current) setPicking(false);
      });
  };
  return (
    <section aria-labelledby={`${id}-pick`} className="grid gap-2 text-sm">
      <h4 id={`${id}-pick`} ref={heading} tabIndex={-1} className="m-0 text-sm">
        Choose an operation
      </h4>
      {list.isPending && <p className="m-0">Loading imported integrations…</p>}
      {list.isError && (
        <p className="m-0">Imported integrations didn’t load. Reload the page to try again.</p>
      )}
      {list.isSuccess && integrations.length === 0 && (
        <p className="m-0">
          No integrations are imported yet. An admin imports an OpenAPI spec with{' '}
          <code>PUT /integrations/{'{name}'}</code>, then it can be picked here.
        </p>
      )}
      {integrations.length > 0 && (
        <div className="grid gap-1">
          <label htmlFor={`${id}-integration`} className="font-medium">
            Integration
          </label>
          <select
            id={`${id}-integration`}
            value={chosen}
            onChange={(e) => {
              setChosen(e.target.value);
            }}
            className={FIELD_INPUT}
          >
            <option value="">Choose…</option>
            {integrations.map((i) => (
              <option key={i.name} value={i.name}>
                {plainText(`${i.title} (${i.name})`)}
              </option>
            ))}
          </select>
        </div>
      )}
      {chosen !== '' && detail.isPending && <p className="m-0">Loading its operations…</p>}
      {chosen !== '' && detail.isError && (
        <p className="m-0">This integration didn’t load. Try another or reload the page.</p>
      )}
      {detail.data !== undefined && (
        <div className="grid gap-1">
          <label htmlFor={`${id}-search`} className="font-medium">
            Search operations
          </label>
          <input
            id={`${id}-search`}
            type="search"
            value={query}
            placeholder="Name, path or tag"
            onChange={(e) => {
              setQuery(e.target.value);
            }}
            className={FIELD_INPUT}
          />
          <p className="m-0 text-xs text-fg-muted" aria-live="polite">
            {results.length === 0
              ? 'No operation matches.'
              : `${String(results.length)} ${results.length === 1 ? 'operation' : 'operations'} shown.`}
          </p>
          {failed && (
            <p role="alert" className="m-0 text-danger-text">
              That operation couldn’t be read, so nothing changed. Try again.
            </p>
          )}
          <ul
            aria-label="Operations"
            className="m-0 grid max-h-72 list-none gap-1 overflow-auto p-0"
          >
            {results.map((op) => (
              <li key={op.id}>
                <button
                  type="button"
                  className="w-full rounded-control border px-2 py-1 text-left"
                  disabled={picking}
                  onClick={() => {
                    pick(op);
                  }}
                >
                  <OperationLine op={op} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {pin !== null && (
        <Button
          variant="secondary"
          className="justify-self-start px-2! py-0.5! text-xs"
          onClick={() => {
            switchTo(false);
            setQuery('');
          }}
        >
          Keep the current operation
        </Button>
      )}
    </section>
  );
}
