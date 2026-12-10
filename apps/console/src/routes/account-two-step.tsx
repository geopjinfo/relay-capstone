import type { Account } from '@relay/contract';
import { useId, useState, type JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { QrCode } from '../components/qr-code.js';
import { Time } from '../components/time.js';
import { useTotp } from '../hooks/use-account.js';
import { SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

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
  const { begin, confirm } = useTotp();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const steps = useId();
  const enrolment = begin.data;

  if (enrolment === undefined) {
    return (
      <form
        aria-label="Set up two-step"
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (password !== '' && !begin.isPending)
            begin.mutate(password, {
              onSuccess: () => {
                setPassword('');
              },
            });
        }}
      >
        <p className="m-0">
          Two-step is off. Turn it on to ask for a code from an authenticator app at sign-in.
        </p>
        <label className={SETTINGS_LABEL}>
          Current password
          <input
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
          <Button type="submit" variant="primary" disabled={password === '' || begin.isPending}>
            {begin.isPending ? 'Starting...' : 'Set up two-step'}
          </Button>
        </div>
        {begin.error !== null && <p role="alert">{why(begin.error)}</p>}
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
        if (CODE.test(digits(code)) && !confirm.isPending)
          confirm.mutate(digits(code), {
            onSuccess: () => {
              // The secret is no longer needed on screen once the app has it.
              begin.reset();
            },
          });
      }}
    >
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
          disabled={!CODE.test(digits(code)) || confirm.isPending}
        >
          {confirm.isPending ? 'Checking...' : 'Turn on two-step'}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            begin.reset();
            confirm.reset();
            setCode('');
          }}
        >
          Cancel
        </Button>
      </div>
      {confirm.error !== null && <p role="alert">{why(confirm.error)}</p>}
    </form>
  );
}

/** Account > Two-step (REQ-725): set up an authenticator app, or turn it off with a code. */
export function TwoStepCard({ account }: { account: Account }): JSX.Element {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-h`} className={SETTINGS_CARD}>
      <h2 id={`${id}-h`} className="m-0 text-base">
        Two-step sign-in
      </h2>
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
              Required: turn this on before working in an organization you share with others.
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
    </section>
  );
}
