import type { SignInOptions, SignupRequest } from '@relay/contract';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@relay/contract/tenancy-rules';
import { useState, type JSX, type SubmitEvent } from 'react';
import { useAccessActions } from '../../hooks/use-access.js';
import { Button, buttonClass } from '../../components/button.js';
import { AccessLayout, Field, failureText, PASSWORD_HINT, FailureLine } from './access-shared.js';

const PROVIDER_NAMES = { google: 'Google', github: 'GitHub' } as const;

/** The first thing the form would be refused for, checked before anything is sent. */
export function signupProblem(
  form: { email: string; password: string; name: string },
  terms: boolean,
): string | null {
  if (form.name.trim() === '') return 'Enter your name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) return 'Enter a valid email address.';
  if (form.password.length < MIN_PASSWORD_LENGTH || form.password.length > MAX_PASSWORD_LENGTH) {
    return `Use a password of at least ${String(MIN_PASSWORD_LENGTH)} characters.`;
  }
  return terms ? null : 'Accept the terms to create an account.';
}

/**
 * `#/signup` (REQ-720, REQ-722, REQ-727). Email and password, or a provider button that starts
 * the provider's flow. From an invite the token rides along, so no personal org is made (D-V3-7).
 */
export function SignupPage(props: {
  options: SignInOptions;
  inviteToken: string | null;
  onSent: (email: string) => void;
}): JSX.Element {
  const actions = useAccessActions();
  const [form, setForm] = useState({ email: '', password: '', name: '' });
  const [terms, setTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { options } = props;

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    const problem = signupProblem(form, terms);
    if (problem !== null) {
      setFailure(problem);
      return;
    }
    // The api trims and lower-cases too; doing it here keeps the inbox page's address the same.
    const request: SignupRequest = {
      email: form.email.trim().toLowerCase(),
      password: form.password,
      display_name: form.name.trim(),
      accept_terms_version: options.terms_version,
      ...(props.inviteToken === null ? {} : { invite_token: props.inviteToken }),
    };
    setBusy(true);
    setFailure(null);
    actions
      .signUp(request)
      .then(() => {
        props.onSent(request.email);
      })
      .catch((error: unknown) => {
        setFailure(failureText(error));
        setBusy(false);
      });
  };

  return (
    <AccessLayout title="Create your Relay account">
      {props.inviteToken !== null && (
        <p>You&apos;re joining from an invite, so no new organization is made for you.</p>
      )}
      {options.providers.length > 0 && (
        <ul className="grid gap-2" aria-label="Sign up with a provider">
          {options.providers.map((provider) => (
            <li key={provider}>
              <a
                className={buttonClass('secondary', 'w-full')}
                href={`/auth/${provider}/start?intent=signup`}
              >
                Continue with {PROVIDER_NAMES[provider]}
              </a>
            </li>
          ))}
        </ul>
      )}
      {options.local && (
        <form className="grid gap-3" noValidate onSubmit={submit} aria-label="Sign up with email">
          <FailureLine text={failure} />
          <Field
            label="Your name"
            autoComplete="name"
            value={form.name}
            onChange={(name) => {
              setForm((f) => ({ ...f, name }));
            }}
          />
          <Field
            label="Work email"
            type="email"
            autoComplete="email"
            value={form.email}
            onChange={(email) => {
              setForm((f) => ({ ...f, email }));
            }}
          />
          <Field
            label="Password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD_LENGTH}
            hint={PASSWORD_HINT}
            value={form.password}
            onChange={(password) => {
              setForm((f) => ({ ...f, password }));
            }}
          />
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={terms}
              onChange={(event) => {
                setTerms(event.target.checked);
              }}
            />
            <span>
              Accept the <a href="/legal/terms">terms</a> and the{' '}
              <a href="/legal/privacy">privacy notice</a>.
            </span>
          </label>
          <Button variant="primary" type="submit" aria-disabled={busy}>
            {busy ? 'Creating account...' : 'Create account'}
          </Button>
        </form>
      )}
      <p>
        Already have an account? <a href="#/sign-in">Sign in</a>
      </p>
    </AccessLayout>
  );
}
