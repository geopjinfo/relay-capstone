import {
  EMAIL_TOKEN_PATTERN,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from '@relay/contract/tenancy-rules';
import { useEffect, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { useAccessActions } from '../../hooks/use-access.js';
import { Button } from '../../components/button.js';
import {
  AccessLayout,
  Field,
  failureText,
  forgetToken,
  PASSWORD_HINT,
  FailureLine,
  StepStrip,
} from './access-shared.js';

/** `#/reset`: ask for a link. The answer is the same whether or not the address has an account. */
export function ResetRequestPage(): JSX.Element {
  const actions = useAccessActions();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    if (!trimmed.includes('@')) {
      setFailure('Enter the email address you sign in with.');
      return;
    }
    setBusy(true);
    setFailure(null);
    actions
      .requestPasswordReset(trimmed)
      .then(() => {
        setSent(true);
      })
      .catch((error: unknown) => {
        setFailure(failureText(error));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  if (sent) {
    return (
      <AccessLayout title="Check your inbox">
        <StepStrip step={2} of={3} label="Check your inbox" />
        <p role="status">
          If {email.trim()} has a Relay account, a reset link is on its way. It works once and lasts
          an hour.
        </p>
        <p>
          <a href="#/sign-in">Back to sign in</a>
        </p>
      </AccessLayout>
    );
  }
  return (
    <AccessLayout title="Reset your password">
      <StepStrip step={1} of={3} label="Email" />
      <form className="grid gap-3" noValidate onSubmit={submit} aria-label="Reset password">
        <FailureLine text={failure} />
        <Field label="Email" type="email" autoComplete="email" value={email} onChange={setEmail} />
        <Button variant="primary" type="submit" aria-disabled={busy}>
          {busy ? 'Sending...' : 'Send reset link'}
        </Button>
      </form>
      <p>
        <a href="#/sign-in">Back to sign in</a>
      </p>
    </AccessLayout>
  );
}

/** `#/reset?token=…`: set a new password. It signs out every session; API keys keep working. */
export function ResetConfirmPage(props: { token: string }): JSX.Element {
  const actions = useAccessActions();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [againError, setAgainError] = useState<string | null>(null);
  const againRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    forgetToken('/reset');
  }, []);

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    if (password !== again) {
      setFailure(null);
      setAgainError("The two passwords don't match.");
      againRef.current?.focus();
      return;
    }
    setAgainError(null);
    if (!EMAIL_TOKEN_PATTERN.test(props.token)) {
      setFailure("That link isn't valid. Ask for a new one.");
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      setFailure(`Use a password of at least ${String(MIN_PASSWORD_LENGTH)} characters.`);
      return;
    }
    setBusy(true);
    setFailure(null);
    setAgainError(null);
    actions
      .confirmPasswordReset({ token: props.token, password })
      .then(() => {
        setDone(true);
      })
      .catch((error: unknown) => {
        setFailure(failureText(error));
        setBusy(false);
      });
  };

  if (done) {
    return (
      <AccessLayout title="Password changed">
        <p role="status">
          You&apos;re signed out everywhere. Sign in with the new password. API keys keep working.
        </p>
        <p>
          <a href="#/sign-in">Sign in</a>
        </p>
      </AccessLayout>
    );
  }
  return (
    <AccessLayout title="Choose a new password">
      <StepStrip step={3} of={3} label="New password" />
      <form className="grid gap-3" noValidate onSubmit={submit} aria-label="Set a new password">
        <FailureLine text={failure} />
        <Field
          label="New password"
          type="password"
          autoComplete="new-password"
          minLength={MIN_PASSWORD_LENGTH}
          hint={PASSWORD_HINT}
          value={password}
          onChange={(value) => {
            setPassword(value);
            setAgainError(null);
          }}
        />
        <Field
          ref={againRef}
          label="Repeat the new password"
          type="password"
          autoComplete="new-password"
          value={again}
          error={againError}
          onChange={(value) => {
            setAgain(value);
            setAgainError(null);
          }}
        />
        <Button variant="primary" type="submit" aria-disabled={busy}>
          {busy ? 'Saving...' : 'Set password'}
        </Button>
      </form>
      <p>
        {/* The address already reads #/reset once the token is dropped, so this link differs. */}
        <a href="#/reset?again">Ask for a new link</a>
      </p>
    </AccessLayout>
  );
}
