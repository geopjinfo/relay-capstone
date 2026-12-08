import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  ExampleKeptReason,
  ExampleWorkflow,
  ExampleLoadResponse,
  ExampleRemoveResponse,
} from '@relay/contract';
import { useLoadExamples, useRemoveExamples } from '../hooks/use-examples.js';
import { Button } from './button.js';
import { ConfirmDialog, type ConfirmCopy } from './confirm-dialog.js';
import { CopyButton } from './copy-button.js';
import { ErrorBanner } from './error-banner.js';

const KEPT_BECAUSE: ReadonlyMap<string, string> = new Map<ExampleKeptReason, string>([
  ['published', 'it was published'],
  ['has_runs', 'it has runs'],
  ['edited', 'it was edited'],
  ['configured', 'settings were added to it'],
]);

// A reason a newer api adds still reads as something, never "undefined".
const keptBecause = (reason: string): string => KEPT_BECAUSE.get(reason) ?? reason;

const REMOVE: ConfirmCopy = {
  title: 'Remove untouched examples?',
  description:
    'Removes every example that is still the draft it was loaded as. An example someone published, ran, edited or added settings to is kept.',
  confirm: 'Remove',
  destructive: true,
};

const RESULT = 'grid gap-1 rounded-control border border-border bg-subtle px-3 py-2 text-sm';

const count = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

type Names = ReadonlyMap<string, string>;

// An id the examples list doesn't know (a template this deployment doesn't serve) stays an id.
const nameOf = (names: Names, id: string): string => names.get(id) ?? id;

function Loaded(props: { result: ExampleLoadResponse; names: Names }): JSX.Element {
  const { result, names } = props;
  const { loaded, skipped, unavailable } = result;
  const name = (id: string): string => nameOf(names, id);
  return (
    <section aria-label="Examples loaded" className={RESULT}>
      <p className="m-0">
        {loaded.length === 0
          ? 'No new examples.'
          : `Loaded ${count(loaded.length, 'example', 'examples')}: ${loaded.map((l) => name(l.template_id)).join(', ')}.`}
      </p>
      {skipped.length > 0 && <p className="m-0">Already loaded: {skipped.map(name).join(', ')}.</p>}
      {unavailable.length > 0 && (
        <p className="m-0">Not available on this deployment: {unavailable.map(name).join(', ')}.</p>
      )}
      {loaded.map(({ workflow_id, template_id, webhook_secret }) =>
        // The api never shows a secret again, so this is the one chance to copy it.
        webhook_secret === null ? null : (
          <p key={workflow_id} className="m-0 flex flex-wrap items-center gap-2">
            <span>
              Webhook secret for {name(template_id)}, shown only now:{' '}
              <code className="break-all">{webhook_secret}</code>
            </span>
            <CopyButton
              value={webhook_secret}
              label={`Copy webhook secret for ${name(template_id)}`}
            />
          </p>
        ),
      )}
    </section>
  );
}

function Removed(props: { result: ExampleRemoveResponse; names: Names }): JSX.Element {
  const { result, names } = props;
  const { removed, kept } = result;
  return (
    <section aria-label="Examples removed" className={RESULT}>
      <p className="m-0">
        {removed.length === 0
          ? 'Nothing was removed.'
          : `Removed ${count(removed.length, 'example', 'examples')}: ${removed.map((id) => nameOf(names, id)).join(', ')}.`}
      </p>
      {kept.map(({ workflow_id, reason }) => (
        <p key={workflow_id} className="m-0">
          Kept {nameOf(names, workflow_id)}: {keptBecause(reason)}.
        </p>
      ))}
    </section>
  );
}

/**
 * Load the showcase templates as example drafts, or remove the ones nobody touched (REQ-346).
 * The api keeps anything someone published, ran, edited or configured, and says why.
 */
export function ExamplesActions(props: { examples: readonly ExampleWorkflow[] }): JSX.Element {
  const { examples } = props;
  // Only the latest answer shows, so a load after a removal replaces its summary.
  const [result, setResult] = useState<
    | { kind: 'load'; data: ExampleLoadResponse }
    | { kind: 'remove'; data: ExampleRemoveResponse; names: Names }
    | null
  >(null);
  // The load answer comes after the list refresh, so the new examples are in it by template.
  const byTemplate: Names = new Map(examples.map((e) => [e.template_id, e.name]));
  // A removed example leaves the list, so its name is kept from before the call.
  const removing = useRef<Names>(new Map());
  const load = useLoadExamples((data) => {
    setResult({ kind: 'load', data });
  });
  const remove = useRemoveExamples((data) => {
    setResult({ kind: 'remove', data, names: removing.current });
  });
  const [confirming, setConfirming] = useState(false);
  const [last, setLast] = useState<'load' | 'remove' | null>(null);
  const summary = useRef<HTMLDivElement>(null);
  // Removing every example takes away the Remove button the confirm would hand focus back to,
  // so the summary takes it instead.
  useEffect(() => {
    if (result?.kind === 'remove') summary.current?.focus();
  }, [result]);
  const busy = load.isPending || remove.isPending;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => {
            setLast('load');
            setResult(null);
            load.mutate();
          }}
        >
          {load.isPending ? 'Loading examples…' : 'Load examples'}
        </Button>
        {examples.length > 0 && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setConfirming(true);
            }}
          >
            {remove.isPending ? 'Removing examples…' : 'Remove untouched examples'}
          </Button>
        )}
      </div>
      {last === 'load' && load.isError && <ErrorBanner error={load.error} />}
      {last === 'remove' && remove.isError && <ErrorBanner error={remove.error} />}
      {/* Mounted from the start, so a screen reader hears the summary when it lands. */}
      <div ref={summary} tabIndex={-1} aria-live="polite">
        {result?.kind === 'load' && <Loaded result={result.data} names={byTemplate} />}
        {result?.kind === 'remove' && <Removed result={result.data} names={result.names} />}
      </div>
      <ConfirmDialog
        copy={confirming ? REMOVE : null}
        onCancel={() => {
          setConfirming(false);
        }}
        onConfirm={() => {
          setConfirming(false);
          removing.current = new Map(examples.map((e) => [e.workflow_id, e.name]));
          setLast('remove');
          setResult(null);
          remove.mutate();
        }}
      />
    </div>
  );
}
