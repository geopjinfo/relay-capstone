import { useEffect, useRef, useState, type JSX } from 'react';
import type {
  ExampleKeptReason,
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

function Loaded(props: { result: ExampleLoadResponse }): JSX.Element {
  const { loaded, skipped, unavailable } = props.result;
  return (
    <section aria-label="Examples loaded" className={RESULT}>
      <p className="m-0">
        {loaded.length === 0
          ? 'No new examples.'
          : `Loaded ${count(loaded.length, 'example', 'examples')}.`}
      </p>
      {skipped.length > 0 && <p className="m-0">Already loaded: {skipped.join(', ')}.</p>}
      {unavailable.length > 0 && (
        <p className="m-0">Not available on this deployment: {unavailable.join(', ')}.</p>
      )}
      {loaded.map(({ workflow_id, webhook_secret }) =>
        // The api never shows a secret again, so this is the one chance to copy it.
        webhook_secret === null ? null : (
          <p key={workflow_id} className="m-0 flex flex-wrap items-center gap-2">
            <span>
              Webhook secret for {workflow_id}, shown only now:{' '}
              <code className="break-all">{webhook_secret}</code>
            </span>
            <CopyButton value={webhook_secret} label={`Copy webhook secret for ${workflow_id}`} />
          </p>
        ),
      )}
    </section>
  );
}

function Removed(props: { result: ExampleRemoveResponse }): JSX.Element {
  const { removed, kept } = props.result;
  return (
    <section aria-label="Examples removed" className={RESULT}>
      <p className="m-0">
        {removed.length === 0
          ? 'Nothing was removed.'
          : `Removed ${count(removed.length, 'example', 'examples')}: ${removed.join(', ')}.`}
      </p>
      {kept.map(({ workflow_id, reason }) => (
        <p key={workflow_id} className="m-0">
          Kept {workflow_id}: {keptBecause(reason)}.
        </p>
      ))}
    </section>
  );
}

/**
 * Load the showcase templates as example drafts, or remove the ones nobody touched (REQ-346).
 * The api keeps anything someone published, ran, edited or configured, and says why.
 */
export function ExamplesActions(props: { hasExamples: boolean }): JSX.Element {
  // Only the latest answer shows, so a load after a removal replaces its summary.
  const [result, setResult] = useState<
    | { kind: 'load'; data: ExampleLoadResponse }
    | { kind: 'remove'; data: ExampleRemoveResponse }
    | null
  >(null);
  const load = useLoadExamples((data) => {
    setResult({ kind: 'load', data });
  });
  const remove = useRemoveExamples((data) => {
    setResult({ kind: 'remove', data });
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
        {props.hasExamples && (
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
      <div ref={summary} tabIndex={-1} aria-live="polite" className="empty:hidden">
        {result?.kind === 'load' && <Loaded result={result.data} />}
        {result?.kind === 'remove' && <Removed result={result.data} />}
      </div>
      <ConfirmDialog
        copy={confirming ? REMOVE : null}
        onCancel={() => {
          setConfirming(false);
        }}
        onConfirm={() => {
          setConfirming(false);
          setLast('remove');
          setResult(null);
          remove.mutate();
        }}
      />
    </div>
  );
}
