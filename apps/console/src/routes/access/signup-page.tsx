import type { SignInOptions, SignupRequest } from '@relay/contract';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@relay/contract/tenancy-rules';
import { useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { useAccessActions } from '../../hooks/use-access.js';
import { providerError } from '../sign-in-page.js';
import { Button } from '../../components/button.js';
import { rememberInvite } from '../../app/pending-invite.js';
import { ProviderLink } from '../../components/provider-link.js';
import { nudge } from '../../motion/nudge.js';
import { AccessLayout, Field, failureText, PASSWORD_HINT, FailureLine } from './access-shared.js';
import { PasswordStrength } from './password-strength.js';

const PROVIDER_NAMES = { google: 'Google', github: 'GitHub' } as const;

/** Why a provider sign-up came back here (REQ-720, REQ-722), in the sign-up page's words. */
export function signupProviderError(code: string | null): string | null {
  if (code === 'no_account') {
    return "We couldn't sign you up with that account. Check its email is verified there, or sign up with your email.";
  }
  if (code === 'link_required') {
    return 'An account with this email already exists. Sign in, or reset your password from the sign-in page, then link this provider from your account page.';
  }
  return providerError(code);
}

/** The provider start link: continuing there accepts the terms this page shows (REQ-727). */
export function providerSignupHref(
  provider: keyof typeof PROVIDER_NAMES,
  termsVersion: string,
  inviteToken: string | null,
): string {
  const query = new URLSearchParams({ intent: 'signup', terms: termsVersion });
  if (inviteToken !== null) query.set('invite', inviteToken);
  return `/auth/${provider}/start?${query.toString()}`;
}

type SignupForm = { email: string; password: string; name: string };
export type SignupErrors = Partial<Record<keyof SignupForm | 'terms', string>>;

/** Why each part of the form would be refused, checked before anything is sent. */
export function signupErrors(form: SignupForm, terms: boolean): SignupErrors {
  const errors: SignupErrors = {};
  if (form.name.trim() === '') errors.name = 'Enter your name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) {
    errors.email = 'Enter a valid email address, like name@company.com.';
  }
  if (form.password.length < MIN_PASSWORD_LENGTH) {
    errors.password = `Use a password of at least ${String(MIN_PASSWORD_LENGTH)} characters.`;
  } else if (form.password.length > MAX_PASSWORD_LENGTH) {
    errors.password = `Use a password of at most ${String(MAX_PASSWORD_LENGTH)} characters.`;
  }
  if (!terms) errors.terms = 'Accept the terms to create an account.';
  return errors;
}

const FIELD_ORDER = ['name', 'email', 'password', 'terms'] as const;

/**
 * `#/signup` (REQ-720, REQ-722, REQ-727). Email and password, or a provider button that starts
 * the provider's flow. From an invite the token rides along, so no personal org is made (D-V3-7).
 * Checked on submit, then live per field: each error sits under its field, and the first one
 * takes focus with one nudge, which Reduced motion cuts (REQ-348).
 */
export function SignupPage(props: {
  options: SignInOptions;
  inviteToken: string | null;
  /** A refused provider sign-up's message, from the address's `error`. */
  providerFailure?: string | null;
  onSent: (email: string) => void;
}): JSX.Element {
  const actions = useAccessActions();
  const [form, setForm] = useState({ email: '', password: '', name: '' });
  const [terms, setTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Errors show only after the first submit, so nobody is told off while still typing.
  const [tried, setTried] = useState(false);
  const strengthId = useId();
  const termsErrorId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const termsInput = useRef<HTMLInputElement>(null);
  const termsRow = useRef<HTMLLabelElement>(null);
  const { options } = props;
  const providerSignup =
    (options.signup || props.inviteToken !== null) && options.providers.length > 0;
  const errors = tried ? signupErrors(form, terms) : {};

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    setTried(true);
    const found = signupErrors(form, terms);
    const first = FIELD_ORDER.find((key) => found[key] !== undefined);
    if (first !== undefined) {
      setFailure(null);
      const input = {
        name: nameInput,
        email: emailInput,
        password: passwordInput,
        terms: termsInput,
      }[first].current;
      input?.focus();
      const shaken = first === 'terms' ? termsRow.current : input;
      if (shaken !== null) nudge(shaken);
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
    <AccessLayout title="Create your Relay account" signupArt>
      {props.inviteToken !== null && (
        <p>You&apos;re joining from an invite, so no new organization is made for you.</p>
      )}
      <FailureLine text={props.providerFailure ?? null} />
      {providerSignup && (
        <ul
          className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2"
          aria-label="Sign up with a provider"
        >
          {options.providers.map((provider) => (
            <li key={provider}>
              <ProviderLink
                provider={PROVIDER_NAMES[provider]}
                href={providerSignupHref(provider, options.terms_version, props.inviteToken)}
                label={`Continue with ${PROVIDER_NAMES[provider]}`}
              />
            </li>
          ))}
        </ul>
      )}
      {providerSignup && (
        <p className="text-sm text-fg-muted">
          Continuing with a provider accepts the <a href="/legal/terms">terms</a> and the{' '}
          <a href="/legal/privacy">privacy notice</a>.
        </p>
      )}
      {options.local && (
        <form className="grid gap-3" noValidate onSubmit={submit} aria-label="Sign up with email">
          <FailureLine text={failure} />
          <Field
            label="Your name"
            autoComplete="name"
            ref={nameInput}
            error={errors.name ?? null}
            value={form.name}
            onChange={(name) => {
              setForm((f) => ({ ...f, name }));
            }}
          />
          <Field
            label="Work email"
            type="email"
            autoComplete="email"
            ref={emailInput}
            error={errors.email ?? null}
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
            ref={passwordInput}
            error={errors.password ?? null}
            describedBy={form.password === '' ? undefined : strengthId}
            value={form.password}
            onChange={(password) => {
              setForm((f) => ({ ...f, password }));
            }}
          >
            <PasswordStrength password={form.password} id={strengthId} />
          </Field>
          <label ref={termsRow} className="flex items-start gap-2">
            <input
              ref={termsInput}
              type="checkbox"
              aria-invalid={errors.terms === undefined ? undefined : true}
              aria-describedby={errors.terms === undefined ? undefined : termsErrorId}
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
          {errors.terms !== undefined && (
            <p id={termsErrorId} className="m-0 text-sm text-danger-text">
              {errors.terms}
            </p>
          )}
          <Button variant="primary" type="submit" aria-disabled={busy}>
            {busy ? 'Creating account...' : 'Create account'}
          </Button>
        </form>
      )}
      <p>
        Already have an account?{' '}
        <a
          href="#/sign-in"
          onClick={() => {
            rememberInvite(props.inviteToken);
          }}
        >
          Sign in
        </a>
      </p>
    </AccessLayout>
  );
}
