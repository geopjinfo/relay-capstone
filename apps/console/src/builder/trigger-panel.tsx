import { useId, useState, type JSX } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import { CopyButton } from '../components/copy-button.js';
import { REDACTED } from './clipboard.js';
import { Commit } from './commit-input.js';
import {
  cronInWords,
  curlExample,
  fireTimeText,
  isTimeZone,
  isTriggerKind,
  newSecret,
  nextFireTimes,
  switchTrigger,
  TRIGGER_KINDS,
  vendorScheme,
  type ExampleInput,
  type TriggerKind,
} from './trigger-setup.js';
import { FIELD_CODE } from '../components/field.js';

type Trigger = WorkflowDefinition['trigger'];

const SMALL = 'px-2 py-1 text-sm';
const KIND_NAMES: Readonly<Record<TriggerKind, string>> = {
  webhook: 'Webhook: another system posts to a URL',
  schedule: 'Schedule: runs on a timetable',
  manual: 'Manual: started from the console or the API',
};
const CODE = 'm-0 overflow-x-auto rounded-control border bg-subtle p-2 font-mono text-xs';

/**
 * Trigger setup (REQ-329): pick how runs start and get what a caller needs. A webhook shows its
 * URL, a secret generated here and shown this once, and a curl command; a schedule reads its cron
 * in words with the next five fire times; a manual trigger shows a sample input and its curl.
 */
export function TriggerPanel(props: {
  workflowId: string;
  trigger: Trigger;
  /** The input the examples send and where it came from. */
  sample: ExampleInput;
  /** Asks for the stored trigger sample, which is read only on request (as the data picker does). */
  onWantSample: () => void;
  /** Whether this deployment fires schedules (RELAY_SCHEDULES); undefined while unknown. */
  schedulesOn: boolean | undefined;
  onChange: (trigger: Trigger, said: string) => void;
  onLeave: () => void;
  now?: () => Date;
  origin?: string;
}): JSX.Element {
  const { trigger } = props;
  const heading = useId();
  // The secret this panel made, kept only in memory: once the draft is saved the api answers
  // with the placeholder, so this is the one time anyone can copy it.
  const [fresh, setFresh] = useState<string | null>(null);
  const [askedSample, setAskedSample] = useState(false);
  const [from] = useState(() => (props.now ?? (() => new Date()))());
  const origin = props.origin ?? window.location.origin;
  const input = props.sample.input;
  const kind = isTriggerKind(trigger.type) ? trigger.type : null;
  const shownSecret = fresh !== null && trigger.secret === fresh ? fresh : null;

  const choose = (next: TriggerKind): void => {
    if (next === kind) return;
    let made: string | null = null;
    const changed = switchTrigger(trigger, next, () => {
      made = newSecret();
      return made;
    });
    setFresh(made);
    props.onChange(
      changed,
      next === 'webhook'
        ? 'The trigger is now a webhook with a new secret. Copy the secret now.'
        : `The trigger is now ${next === 'schedule' ? 'a schedule' : 'manual'}.`,
    );
  };

  return (
    <section aria-labelledby={heading} className="grid gap-2 rounded-control border p-3">
      <h2 id={heading} className="m-0 text-base">
        Trigger
      </h2>
      <fieldset className="m-0 grid gap-1 border-0 p-0">
        <legend className="mb-1 text-sm font-medium">How runs start</legend>
        {kind === null && (
          <p className="m-0 text-sm text-fg-muted">
            This workflow starts on <code>{trigger.type}</code>, which is set in the JSON view.
            Picking a type below replaces it.
          </p>
        )}
        {TRIGGER_KINDS.map((k) => (
          <label key={k} className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              name={`${heading}-kind`}
              checked={kind === k}
              onChange={() => {
                choose(k);
              }}
            />
            {KIND_NAMES[k]}
          </label>
        ))}
      </fieldset>
      {kind === 'webhook' && (
        <WebhookSetup
          url={`${origin}/hooks/${encodeURIComponent(props.workflowId)}`}
          curl={curlExample({
            origin,
            workflowId: props.workflowId,
            kind: 'webhook',
            input,
            secret: shownSecret,
          })}
          hasSecret={trigger.secret !== undefined && trigger.secret.trim() !== ''}
          vendor={vendorScheme(trigger)}
          signingSecret={trigger.signing_secret ?? null}
          shownSecret={shownSecret}
          kept={trigger.secret === REDACTED}
          onNewSecret={() => {
            const made = newSecret();
            setFresh(made);
            props.onChange(
              { ...trigger, secret: made },
              'A new secret is set. Copy it now; callers using the old one stop working once this is published.',
            );
          }}
        />
      )}
      {kind === 'schedule' && (
        <ScheduleSetup
          trigger={trigger}
          from={from}
          schedulesOn={props.schedulesOn}
          onChange={props.onChange}
          onLeave={props.onLeave}
        />
      )}
      {kind === 'manual' && (
        <>
          <p className="m-0 text-sm">
            Start a run with Run now on the workflow page, or from code with an API key:
          </p>
          <Example
            label="Example request"
            text={curlExample({
              origin,
              workflowId: props.workflowId,
              kind: 'manual',
              input,
              secret: null,
            })}
          />
        </>
      )}
      {kind !== 'schedule' && kind !== null && (
        <p className="m-0 text-xs text-fg-muted">
          {props.sample.from === 'example'
            ? `The example sends the usage example “${props.sample.name}”.`
            : props.sample.from === 'stored'
              ? 'The example sends the first stored trigger sample.'
              : askedSample
                ? 'The example sends an empty input until a stored trigger sample arrives, if there is one.'
                : 'The example sends an empty input.'}{' '}
          {props.sample.from === 'none' && !askedSample && (
            <Button
              variant="link"
              className="text-xs"
              onClick={() => {
                setAskedSample(true);
                props.onWantSample();
              }}
            >
              Use the stored trigger sample
            </Button>
          )}
        </p>
      )}
    </section>
  );
}

function Example(props: { label: string; text: string }): JSX.Element {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="grid gap-1">
      <div className="flex items-center gap-2">
        <span id={id} className="text-sm font-medium">
          {props.label}
        </span>
        <CopyButton value={props.text} label={`Copy ${props.label.toLowerCase()}`} />
      </div>
      <pre className={CODE}>
        <code>{props.text}</code>
      </pre>
    </div>
  );
}

function WebhookSetup(props: {
  url: string;
  curl: string;
  hasSecret: boolean;
  shownSecret: string | null;
  /** The saved secret, behind the api's placeholder. */
  kept: boolean;
  /** A vendor that signs this webhook itself (github, stripe…), or null. */
  vendor: string | null;
  /** The secrets-store name a Standard Webhooks signature uses, or null. */
  signingSecret: string | null;
  onNewSecret: () => void;
}): JSX.Element {
  const secretId = useId();
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">URL</span>
        <code className="break-all">{props.url}</code>
        <CopyButton value={props.url} label="Copy the webhook URL" />
      </div>
      <div className="grid gap-1 text-sm">
        <span className="font-medium" id={`${secretId}-label`}>
          {props.vendor === null
            ? 'Secret (sent as the X-Relay-Secret header)'
            : 'Secret (Relay still needs one to publish; the vendor never sends it)'}
        </span>
        {props.shownSecret !== null ? (
          <>
            <div className="flex items-center gap-2">
              <input
                readOnly
                aria-labelledby={`${secretId}-label`}
                aria-describedby={`${secretId}-once`}
                value={props.shownSecret}
                className={`w-full ${FIELD_CODE}`}
              />
              <CopyButton value={props.shownSecret} label="Copy the secret" />
            </div>
            <p id={`${secretId}-once`} className="m-0 text-fg-muted">
              Shown once: copy it now. Saving the draft keeps it, and after that Relay only shows
              that a secret is set.
            </p>
          </>
        ) : props.hasSecret ? (
          <p className="m-0 text-fg-muted">
            {props.kept
              ? 'A secret is set and hidden. Callers keep using the one they have.'
              : 'A secret is set in the JSON view.'}
          </p>
        ) : (
          <p className="m-0 text-danger">A webhook needs a secret before it can be published.</p>
        )}
        <div>
          <Button variant="secondary" className={SMALL} onClick={props.onNewSecret}>
            {props.hasSecret ? 'Replace the secret' : 'Generate a secret'}
          </Button>
        </div>
      </div>
      {props.vendor !== null ? (
        <p className="m-0 text-sm">
          Signed by {props.vendor}: Relay checks {props.vendor}’s own signature header with the
          secret named “{props.signingSecret ?? ''}”, so callers send no X-Relay-Secret. Paste the
          URL into {props.vendor}’s webhook settings; a hand-made request can’t carry that
          signature, so there is no example to copy.
        </p>
      ) : (
        <Example label="Example request" text={props.curl} />
      )}
      {props.vendor === null && props.signingSecret !== null && (
        <p className="m-0 text-xs text-fg-muted">
          Callers must also sign each request with Standard Webhooks headers using the secret named
          “{props.signingSecret}”; the example leaves them out.
        </p>
      )}
      {props.vendor === null && props.shownSecret === null && props.hasSecret && (
        <p className="m-0 text-xs text-fg-muted">
          The example reads the secret from <code>$RELAY_SECRET</code>.
        </p>
      )}
    </>
  );
}

function ScheduleSetup(props: {
  trigger: Trigger;
  from: Date;
  schedulesOn: boolean | undefined;
  onChange: (trigger: Trigger, said: string) => void;
  onLeave: () => void;
}): JSX.Element {
  const { trigger } = props;
  const cron = trigger.cron ?? '';
  // A zone needs schedules on: with them off publish refuses the key, so it's offered only then,
  // but one the draft already names is still shown and used, with a way to drop it.
  const zone = trigger.timezone ?? 'UTC';
  const showZone = props.schedulesOn === true;
  const dropZone = (): void => {
    const rest = { ...trigger };
    delete rest.timezone;
    props.onChange(rest, 'The schedule now runs in UTC.');
  };
  const fires = nextFireTimes(cron, zone, props.from);
  const words = cronInWords(cron);
  const listId = useId();
  return (
    <>
      {props.schedulesOn !== true && (
        <p className="m-0 rounded-control border border-warning-solid bg-warning-subtle p-2 text-sm">
          {props.schedulesOn === false
            ? 'Schedules are off in this deployment (RELAY_SCHEDULES), so this workflow won’t start on its own yet. The times below are when it would.'
            : 'Relay couldn’t say whether schedules are on here. The times below are when this would fire.'}
        </p>
      )}
      <Commit
        label="Cron (minute hour day month weekday)"
        value={cron}
        check={(text) => {
          // Checked in UTC so a bad zone can't hide a bad cron.
          const r = nextFireTimes(text, 'UTC', props.from, 1);
          return !r.ok && r.field === 'cron' ? r.message : null;
        }}
        onCommit={(text) => {
          props.onChange({ ...trigger, cron: text.trim() }, `The schedule is now ${text.trim()}.`);
        }}
        onLeave={props.onLeave}
        maxLength={200}
      />
      {props.schedulesOn !== true && trigger.timezone !== undefined && (
        <div className="grid gap-1 text-sm">
          <p className="m-0">
            {props.schedulesOn === false
              ? `This schedule names the time zone ${zone}, which publish refuses while schedules are off.`
              : `This schedule names the time zone ${zone}, which publish refuses unless schedules are on.`}
          </p>
          <div>
            <Button variant="secondary" className={SMALL} onClick={dropZone}>
              Use UTC instead
            </Button>
          </div>
        </div>
      )}
      {showZone && (
        <Commit
          label="Time zone (IANA, for example Europe/London)"
          value={trigger.timezone ?? ''}
          check={(text) =>
            text === '' || isTimeZone(text)
              ? null
              : `"${text}" is not a time zone this browser knows.`
          }
          onCommit={(text) => {
            if (text === '') dropZone();
            else
              props.onChange({ ...trigger, timezone: text }, `The schedule now runs in ${text}.`);
          }}
          onLeave={props.onLeave}
          maxLength={64}
        />
      )}
      <p className="m-0 text-sm">
        {words === null ? 'A custom schedule.' : `${words}, ${zone} time.`}
      </p>
      {fires.ok ? (
        fires.times.length === 0 ? (
          <p className="m-0 text-sm">This cron has no times left to fire.</p>
        ) : (
          <div className="grid gap-1 text-sm">
            <span id={listId} className="font-medium">
              Next {fires.times.length === 1 ? 'time' : `${String(fires.times.length)} times`}
            </span>
            <ol aria-labelledby={listId} className="m-0 grid gap-0.5 pl-5">
              {fires.times.map((t) => (
                <li key={t.getTime()}>
                  <time dateTime={t.toISOString()}>{fireTimeText(t, zone)}</time>
                </li>
              ))}
            </ol>
          </div>
        )
      ) : (
        fires.field === 'timezone' && <p className="m-0 text-sm text-danger">{fires.message}</p>
      )}
    </>
  );
}
