import { useId, useState, type JSX, type SubmitEvent } from 'react';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { Time } from '../components/time.js';
import { useAiRoutes, useDefaultRoute, useRunKey } from '../hooks/use-ai-settings.js';
import {
  refusal,
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

const HINT = 'm-0 text-sm text-fg-muted';

function RunKey(props: { writable: boolean }): JSX.Element {
  const id = useId();
  const { key, mint } = useRunKey();
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState('');

  function doMint(): void {
    if (mint.isPending) return;
    setStatus('');
    mint.mutate(undefined, {
      onSuccess: (minted) => {
        setStatus(`Run key minted, generation ${String(minted.generation)}.`);
      },
      onError: (error) => {
        setStatus(`Could not mint the run key. ${refusal(error, 'Try again.')}`);
      },
    });
  }

  if (key.data === undefined) return <SettingsReadState query={key} />;
  const current = key.data;
  return (
    <article aria-labelledby={`${id}-title`} className={SETTINGS_CARD}>
      <h3 id={`${id}-title`} className="m-0 text-base">
        Run key
      </h3>
      {key.isError && <SettingsReadState query={key} />}
      {current === null ? (
        <p className="m-0">
          No run key yet. AI steps that name a route fail until an admin mints one.
        </p>
      ) : (
        <dl className="m-0 grid gap-1">
          <div>
            <dt className="text-fg-muted">Key</dt>
            <dd className="m-0 font-mono text-sm">{current.keyId}</dd>
          </div>
          <div>
            <dt className="text-fg-muted">Generation</dt>
            <dd className="m-0">{current.generation}</dd>
          </div>
          <div>
            <dt className="text-fg-muted">Minted</dt>
            <dd className="m-0">
              <Time value={current.mintedAt} />
            </dd>
          </div>
        </dl>
      )}
      <p className={HINT}>
        Runs call this workspace&apos;s routes with it. Relay keeps it sealed and never shows it.
      </p>
      {props.writable && (
        <Button
          variant={current === null ? 'primary' : 'secondary'}
          className="justify-self-start"
          aria-disabled={mint.isPending}
          onClick={() => {
            if (current === null) doMint();
            else setConfirming(true);
          }}
        >
          {current === null ? 'Mint run key' : 'Replace run key'}
        </Button>
      )}
      <p role="status" className="m-0 empty:hidden">
        {status}
      </p>
      <ConfirmDialog
        copy={
          confirming
            ? {
                title: 'Replace the run key?',
                description:
                  'The current key stops working at once. Routed steps that start after this use the new one.',
                confirm: 'Replace run key',
                destructive: true,
              }
            : null
        }
        onCancel={() => {
          setConfirming(false);
        }}
        onConfirm={() => {
          setConfirming(false);
          doMint();
        }}
      />
    </article>
  );
}

const NONE = '';

function DefaultRoute(props: { writable: boolean }): JSX.Element {
  const id = useId();
  const { current, save } = useDefaultRoute();
  const { routes } = useAiRoutes();
  const [picked, setPicked] = useState<string | null>(null);
  const [status, setStatus] = useState('');

  if (current.data === undefined) return <SettingsReadState query={current} />;
  const saved = current.data;
  const choice = picked ?? saved.route ?? NONE;
  const live = (routes.data ?? []).filter((r) => !r.retired).map((r) => r.alias);
  // A default retired after it was set still shows, so the select never hides what is stored.
  const options =
    saved.route !== null && !live.includes(saved.route) ? [...live, saved.route] : live;
  const retired = saved.route !== null && routes.data !== undefined && !live.includes(saved.route);
  // The select offers only what the list holds, so it waits for the list rather than showing
  // just "No default" while it loads.
  const listed = routes.data !== undefined && !routes.isError;

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (save.isPending) return;
    const route = choice === NONE ? null : choice;
    setStatus('');
    save.mutate(
      { route, version: saved.version },
      {
        onSuccess: (next) => {
          setPicked(null);
          setStatus(
            next.route === null
              ? 'Saved. New AI steps start with no route.'
              : `Saved. New AI steps start on ${next.route}.`,
          );
        },
        onError: (error) => {
          setStatus(`Could not save the default route. ${refusal(error, 'Try again.')}`);
        },
      },
    );
  }

  return (
    <form aria-labelledby={`${id}-title`} className={SETTINGS_CARD} noValidate onSubmit={submit}>
      <h3 id={`${id}-title`} className="m-0 text-base">
        Default route for new AI steps
      </h3>
      {current.isError && <SettingsReadState query={current} />}
      {/* Without the list the select would look empty, so say why instead of offering it. */}
      {props.writable && !listed && <SettingsReadState query={routes} />}
      {props.writable && listed ? (
        <label className={SETTINGS_LABEL}>
          Route
          <select
            className={`${SETTINGS_INPUT} min-h-8`}
            value={choice}
            onChange={(event) => {
              setPicked(event.currentTarget.value);
              setStatus('');
            }}
          >
            <option value={NONE}>No default</option>
            {options.map((alias) => (
              <option key={alias} value={alias}>
                {live.includes(alias) ? alias : `${alias} (retired)`}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <dl className="m-0">
          <dt className="text-fg-muted">Route</dt>
          <dd className="m-0">{saved.route ?? 'No default'}</dd>
        </dl>
      )}
      {retired && (
        <p className="m-0 text-sm text-danger-text">
          {saved.route} is retired: AI steps that call it fail.
          {props.writable ? ' Pick another route.' : ' An admin can pick another route.'}
        </p>
      )}
      <p className={HINT}>
        The builder gives a new AI step this route. Steps you already added keep theirs, and
        published workflows never change.
      </p>
      {props.writable && listed && (
        <Button
          type="submit"
          className="justify-self-start"
          disabled={save.isPending || choice === (saved.route ?? NONE)}
        >
          Save default route
        </Button>
      )}
      <p role="status" className="m-0 empty:hidden">
        {status}
      </p>
    </form>
  );
}

/**
 * Admin > AI: how runs reach the workspace's routes (REQ-416 part four). The run key needs the
 * secrets store; the default route only seeds the builder (D-1642).
 */
export function RunRouting(props: { writable: boolean; secretsOn: boolean }): JSX.Element {
  return (
    <div className="grid min-w-0 gap-2">
      {props.secretsOn ? (
        <RunKey writable={props.writable} />
      ) : (
        <p className="m-0">
          Runs call routes with a run key, which needs the secrets store. Enable{' '}
          <code>RELAY_SECRETS</code> on the api, then restart it.
        </p>
      )}
      <DefaultRoute writable={props.writable} />
    </div>
  );
}
