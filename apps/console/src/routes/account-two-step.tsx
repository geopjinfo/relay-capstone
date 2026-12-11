import type { Account, TotpEnrolment } from '@relay/contract';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { QrCode } from '../components/qr-code.js';
import { Time } from '../components/time.js';
import { useTotp } from '../hooks/use-account.js';
import { Panel } from '../components/panel.js';
import { SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

const CODE = /^[0-9]{6}$/;

/** Codes as typed, spaces and dashes dropped, so "123 456" from an app's display still works. */
const digits = (typed: string): string => typed.replace(/[\s-]/g, '');

/** The secret in groups of four, the way authenticator apps show what to type. */
const grouped = (secret: string): string => secret.replace(/(.{4})(?=.)/g, '$1 ');

/** The api's own words, except for the throttle, which gets a plain wait. */
function why(error: unknown): string {
  if (!(error instanceof ApiError))
    return "Couldn't reach Relay. Check your connection and try again.";
  // The lock lasts minutes, longer than the client's capped Retry-After can say (REQ-725).
  if (error.code === 'rate_limited')
    return 'Too many tries. Wait a few minutes, then try again. Sign-in isn’t affected.';
  return error.code !== null
    ? error.message
    : `Relay couldn't answer (HTTP ${String(error.status)}).`;
}

function CodeField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}): JSX.Element {
  return (
    <label className={SETTINGS_LABEL}>
      {props.label}
      <input
        className={`${SETTINGS_INPUT} max-w-40 font-mono`}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={9}
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      />
    </label>
  );
}

function TurnOff(): JSX.Element {
  const { disable } = useTotp();
  const [code, setCode] = useState('');
  const ready = CODE.test(digits(code)) && !disable.isPending;
  return (
    <form
      aria-label="Turn off two-step"
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready)
          disable.mutate(digits(code), {
            onSettled: () => {
              setCode('');
            },
          });
      }}
    >
      <p className="m-0">
        Two-step is on. Sign-in asks for a code from your authenticator app after the password.
      </p>
      <CodeField label="Current code, to turn it off" value={code} onChange={setCode} />
      <div>
        <Button type="submit" variant="secondary" disabled={!ready}>
          {disable.isPending ? 'Turning off...' : 'Turn off two-step'}
        </Button>
      </div>
      {disable.error !== null && <p role="alert">{why(disable.error)}</p>}
    </form>
  );
}

function TurnOn(): JSX.Element {
  const { begin, confirm, refresh } = useTotp();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // The secret lives here only: no query or mutation cache holds it (REQ-725).
  const [enrolment, setEnrolment] = useState<TotpEnrolment | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(null);
  const [lapsed, setLapsed] = useState(false);
  const steps = useId();
  const stepsLead = useRef<HTMLParagraphElement>(null);
  const passwordField = useRef<HTMLInputElement>(null);
  const shown = useRef<boolean | null>(null);
  // Focus follows the step: to the instructions when the key appears, back to the password
  // when set-up is cancelled or lapses, so nobody is left on a button that is gone.
  useEffect(() => {
    const now = enrolment !== null;
    if (shown.current !== null && shown.current !== now) {
      (now ? stepsLead.current : passwordField.current)?.focus();
    }
    shown.current = now;
  }, [enrolment]);

  const startAgain = (): void => {
    setEnrolment(null);
    setLapsed(false);
    setCode('');
    confirm.reset();
  };

  if (enrolment === null) {
    return (
      <form
        aria-label="Set up two-step"
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (password === '' || starting) return;
          setStarting(true);
          setStartError(null);
          begin(password)
            .then((made) => {
              setPassword('');
              setEnrolment(made);
            })
            .catch((error: unknown) => {
              setStartError(error);
              // Turned on in another tab: re-read, and the card shows Turn off instead.
              if (error instanceof ApiError && error.code === 'totp_already_enabled') {
                void refresh();
              }
            })
            .finally(() => {
              setStarting(false);
            });
        }}
      >
        <p className="m-0">
          Two-step is off. Turn it on to ask for a code from an authenticator app at sign-in.
        </p>
        <label className={SETTINGS_LABEL}>
          Current password
          <input
            ref={passwordField}
            type="password"
            className={SETTINGS_INPUT}
            autoComplete="current-password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
          />
        </label>
        <div>
          <Button type="submit" variant="primary" disabled={password === '' || starting}>
            {starting ? 'Starting...' : 'Set up two-step'}
          </Button>
        </div>
        {startError !== null && <p role="alert">{why(startError)}</p>}
      </form>
    );
  }

  return (
    <form
      aria-label="Confirm two-step"
      aria-describedby={steps}
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!CODE.test(digits(code)) || confirm.isPending) return;
        // A lapsed set-up refuses every code, so say so instead of sending one.
        if (Date.now() >= Date.parse(enrolment.expires_at)) {
          setLapsed(true);
          return;
        }
        confirm.mutate(digits(code), {
          onError: () => {
            // A code is good once; the next try needs the next one.
            setCode('');
          },
        });
      }}
    >
      <p ref={stepsLead} tabIndex={-1} className="m-0 font-semibold outline-none">
        Finish setting up two-step
      </p>
      <ol id={steps} className="m-0 grid gap-1 pl-4">
        <li>
          Scan the code with your authenticator app. On this device,{' '}
          <a href={enrolment.otpauth_uri}>open it in the app</a> or type the key instead.
        </li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      <QrCode value={enrolment.otpauth_uri} label="QR code to add Relay to an authenticator app" />
      <p className="m-0">
        <span className="block text-sm text-fg-muted">Setup key (shown once)</span>
        <code className="font-mono text-base break-all">{grouped(enrolment.secret)}</code>
      </p>
      <p className="m-0 text-sm text-fg-muted">
        Finish by <Time value={enrolment.expires_at} />, or set up again.
      </p>
      <CodeField label="Code from the app" value={code} onChange={setCode} />
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          variant="primary"
          disabled={!CODE.test(digits(code)) || confirm.isPending || lapsed}
        >
          {confirm.isPending ? 'Checking...' : 'Turn on two-step'}
        </Button>
        <Button variant="ghost" onClick={startAgain}>
          {lapsed ? 'Start again' : 'Cancel'}
        </Button>
      </div>
      {lapsed ? (
        <p role="alert">This set-up has expired. Start again with your password for a new key.</p>
      ) : (
        confirm.error !== null && <p role="alert">{why(confirm.error)}</p>
      )}
    </form>
  );
}

/** Account > Two-step (REQ-725): set up an authenticator app, or turn it off with a code. */
export function TwoStepCard({
  account,
  embedded = false,
}: {
  account: Account;
  embedded?: boolean;
}): JSX.Element {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const was = useRef(account.totp_enabled);
  // Turning it on or off swaps the card's form, so focus moves to the card's heading.
  useEffect(() => {
    if (was.current !== account.totp_enabled) heading.current?.focus();
    was.current = account.totp_enabled;
  }, [account.totp_enabled]);
  const body = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0">
          <h3
            id={`${id}-h`}
            ref={heading}
            tabIndex={-1}
            className="m-0 text-sm font-semibold outline-none"
          >
            Two-step sign-in
          </h3>
          <p className="m-0 text-sm text-fg-muted">Authenticator app (TOTP)</p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-1.5 text-xs">
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-full ${account.totp_enabled ? 'bg-success-solid' : 'bg-fg-subtle'}`}
          />
          {account.totp_enabled ? 'On' : 'Off'}
        </span>
      </div>
      {account.totp_enabled && account.totp_required ? (
        // Single mode, or an org shared with others: the api refuses to turn it off.
        <p className="m-0">
          Two-step is on, and it has to stay on: this install, or an organization you share with
          others, requires it for password sign-in.
        </p>
      ) : account.totp_enabled ? (
        <TurnOff />
      ) : account.has_password ? (
        <>
          {account.totp_required && (
            <p className="m-0 font-semibold">
              Required: this install, or an organization you share with others, asks for it.
            </p>
          )}
          <TurnOn />
        </>
      ) : (
        <p className="m-0">
          Two-step adds a code to password sign-in. This account signs in with a provider only, so
          set a password above first.
        </p>
      )}
    </>
  );
  if (embedded) return <div className="grid gap-3">{body}</div>;
  return (
    <Panel titleId={`${id}-panel`} title="Two-step sign-in">
      {body}
    </Panel>
  );
}
